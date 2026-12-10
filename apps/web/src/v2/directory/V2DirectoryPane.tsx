import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Columns2Icon,
  CornerDownRightIcon,
  FileDiffIcon,
  GitBranchIcon,
  Link2Icon,
  MessageSquareIcon,
  PaletteIcon,
  PanelLeftCloseIcon,
  PinIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  TerminalIcon,
} from "lucide-react";
import { useState, type RefObject } from "react";

import type { V2ShowcaseProject, V2ShowcaseThread } from "../data/showcaseData";
import {
  setV2Appearance,
  useV2Appearance,
  type V2DataMode,
  type V2GlassTier,
  type V2MaterialId,
} from "../state/appearanceStore";
import { toggleV2Popover, useV2ActivePopover } from "../state/popoverStore";

export interface V2DirectoryPaneProps {
  readonly projects: ReadonlyArray<V2ShowcaseProject>;
  readonly threads: ReadonlyArray<V2ShowcaseThread>;
  readonly selectedThreadId: string;
  readonly activeSource: "live" | "showcase";
  readonly hasLiveData: boolean;
  readonly connectedEnvironmentCount: number;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly isFloatingDrawer?: boolean;
  readonly onSelectThread: (threadId: string) => void;
  readonly onCreateDraft: () => void;
  readonly onCollapse: () => void;
  readonly onPin?: () => void;
  readonly onOpenConnect: () => void;
}

export function V2DirectoryPane({
  projects,
  threads,
  selectedThreadId,
  activeSource,
  hasLiveData,
  connectedEnvironmentCount,
  searchInputRef,
  isFloatingDrawer = false,
  onSelectThread,
  onCreateDraft,
  onCollapse,
  onPin,
  onOpenConnect,
}: V2DirectoryPaneProps) {
  const gt = useGT();
  const appearance = useV2Appearance();
  const activePopover = useV2ActivePopover();
  const materialMenuOpen = activePopover === "appearance";
  const [query, setQuery] = useState("");
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedParents, setExpandedParents] = useState<ReadonlySet<string>>(() => new Set());

  const materialOptions: ReadonlyArray<{
    readonly id: V2MaterialId;
    readonly label: string;
    readonly swatch: string;
  }> = [
    { id: "obsidian-aurora", label: gt("Obsidian Aurora"), swatch: "#16213e" },
    { id: "daylight-ice", label: gt("Daylight Ice"), swatch: "#dbeafe" },
    { id: "titanium-obsidian", label: gt("Titanium Obsidian"), swatch: "#1b1d24" },
    { id: "nebula-translucent", label: gt("Nebula Translucent"), swatch: "#2a1f5d" },
  ];

  const dataModeOptions: ReadonlyArray<{ readonly id: V2DataMode; readonly label: string }> = [
    { id: "showcase", label: gt("Showcase") },
    { id: "live", label: hasLiveData ? gt("Live (read-only)") : gt("Live (offline)") },
  ];

  const trimmedQuery = query.trim().toLowerCase();
  const threadById = new Map(threads.map((thread) => [thread.id, thread]));
  const childrenByParentId = new Map<string, V2ShowcaseThread[]>();

  for (const thread of threads) {
    if (thread.parentId && thread.parentId !== thread.id && threadById.has(thread.parentId)) {
      const siblings = childrenByParentId.get(thread.parentId);
      if (siblings) siblings.push(thread);
      else childrenByParentId.set(thread.parentId, [thread]);
    }
  }

  const selectedAncestors = new Set<string>();
  {
    let cursor = threadById.get(selectedThreadId)?.parentId;
    while (cursor && !selectedAncestors.has(cursor)) {
      selectedAncestors.add(cursor);
      cursor = threadById.get(cursor)?.parentId;
    }
  }

  const subtreeMatches = (threadId: string, seen = new Set<string>()): boolean => {
    if (!trimmedQuery) return true;
    if (seen.has(threadId)) return false;
    seen.add(threadId);
    const thread = threadById.get(threadId);
    if (!thread) return false;
    if (thread.title.toLowerCase().includes(trimmedQuery)) return true;
    const kids = childrenByParentId.get(threadId) ?? [];
    return kids.some((child) => subtreeMatches(child.id, seen));
  };

  const rootThreads = threads.filter(
    (thread) =>
      (!thread.parentId || thread.parentId === thread.id || !threadById.has(thread.parentId)) &&
      subtreeMatches(thread.id),
  );

  const toggleProject = (projectId: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const toggleParentExpanded = (parentId: string) => {
    setExpandedParents((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  const groups = projects
    .map((project) => ({
      project,
      items: rootThreads.filter((thread) => thread.projectId === project.id),
    }))
    .filter((group) => group.items.length > 0 || !trimmedQuery);

  const orphanThreads = rootThreads.filter(
    (thread) => !projects.some((project) => project.id === thread.projectId),
  );

  return (
    <aside className="v2-dir" data-v2-directory="true">
      {/* 36px top bar: drag-region only when docked (never inside floating Arc drawer) */}
      <div className={isFloatingDrawer ? "v2-dir-top" : "v2-dir-top v2-drag"}>
        <label className="v2-search-pill v2-no-drag">
          <SearchIcon size={12} strokeWidth={1.65} aria-hidden />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={gt("Search")}
            aria-label={gt("Search")}
          />
        </label>
        <button
          type="button"
          className="v2-icon-btn"
          aria-label={gt("New thread")}
          onClick={onCreateDraft}
        >
          <PlusIcon size={14} strokeWidth={1.65} />
        </button>
        {isFloatingDrawer ? (
          <button
            type="button"
            className="v2-icon-btn v2-dir-pin-btn"
            aria-label={gt("Pin sidebar")}
            onClick={onPin}
          >
            <PinIcon size={13} strokeWidth={1.7} />
          </button>
        ) : (
          <button
            type="button"
            className="v2-icon-btn v2-dir-collapse-btn"
            aria-label={gt("Collapse sidebar")}
            onClick={onCollapse}
          >
            <PanelLeftCloseIcon size={13.5} strokeWidth={1.65} />
          </button>
        )}
      </div>

      {/* Zero-badge directory tree */}
      <div className="v2-dir-tree v2-scroll">
        {groups.map(({ project, items }) => {
          const isCollapsed = collapsedProjects.has(project.id);
          return (
            <div key={project.id} className="v2-proj-group">
              <button
                type="button"
                className="v2-proj-head"
                onClick={() => toggleProject(project.id)}
              >
                {isCollapsed ? (
                  <ChevronRightIcon size={12} strokeWidth={1.65} />
                ) : (
                  <ChevronDownIcon size={12} strokeWidth={1.65} />
                )}
                <span className="v2-proj-name">{project.name}</span>
                <span
                  className="v2-proj-add"
                  role="button"
                  tabIndex={-1}
                  aria-label={gt("New thread")}
                  onClick={(event) => {
                    event.stopPropagation();
                    onCreateDraft();
                  }}
                >
                  <PlusIcon size={11} strokeWidth={1.7} />
                </span>
              </button>

              {!isCollapsed
                ? items.map((thread) => (
                    <DirectoryThreadTree
                      key={thread.id}
                      thread={thread}
                      depth={0}
                      selectedThreadId={selectedThreadId}
                      childrenByParentId={childrenByParentId}
                      expandedParents={expandedParents}
                      selectedAncestors={selectedAncestors}
                      hasSearchQuery={trimmedQuery.length > 0}
                      subtreeMatches={subtreeMatches}
                      onSelectThread={onSelectThread}
                      onToggleExpand={toggleParentExpanded}
                    />
                  ))
                : null}
            </div>
          );
        })}

        {orphanThreads.length > 0 ? (
          <div className="v2-proj-group">
            {orphanThreads.map((thread) => (
              <DirectoryThreadTree
                key={thread.id}
                thread={thread}
                depth={0}
                selectedThreadId={selectedThreadId}
                childrenByParentId={childrenByParentId}
                expandedParents={expandedParents}
                selectedAncestors={selectedAncestors}
                hasSearchQuery={trimmedQuery.length > 0}
                subtreeMatches={subtreeMatches}
                onSelectThread={onSelectThread}
                onToggleExpand={toggleParentExpanded}
              />
            ))}
          </div>
        ) : null}
      </div>

      {/* 36px bottom rail: Archive + connect + M1 material switcher + 4 monochrome ghost icons */}
      <div className="v2-dir-foot" data-v2-popover-root="true" style={{ position: "relative" }}>
        <div className="v2-dir-foot-left">
          <button type="button" className="v2-icon-btn" aria-label={gt("Archived")}>
            <ArchiveIcon size={13.5} strokeWidth={1.65} />
          </button>
          <button
            type="button"
            className="v2-icon-btn"
            data-active={connectedEnvironmentCount > 0 ? "true" : undefined}
            aria-label={gt("Connect")}
            onClick={onOpenConnect}
          >
            <Link2Icon size={13.5} strokeWidth={1.65} />
          </button>
        </div>

        <div className="v2-dir-foot-icons">
          <button
            type="button"
            className="v2-icon-btn"
            data-active={materialMenuOpen ? "true" : undefined}
            aria-label={gt("Appearance")}
            onClick={() => toggleV2Popover("appearance")}
          >
            <PaletteIcon size={13.5} strokeWidth={1.65} />
          </button>
          <button type="button" className="v2-icon-btn" aria-label={gt("Terminal")}>
            <TerminalIcon size={13.5} strokeWidth={1.65} />
          </button>
          <button type="button" className="v2-icon-btn" aria-label={gt("Diff")}>
            <FileDiffIcon size={13.5} strokeWidth={1.65} />
          </button>
          <button type="button" className="v2-icon-btn" aria-label={gt("Layout")}>
            <Columns2Icon size={13.5} strokeWidth={1.65} />
          </button>
          <button
            type="button"
            className="v2-icon-btn"
            aria-label={gt("Settings")}
            onClick={() => toggleV2Popover("appearance")}
          >
            <SettingsIcon size={13.5} strokeWidth={1.65} />
          </button>
        </div>

        {materialMenuOpen ? (
          <div className="v2-popover" role="menu" style={{ left: 8, bottom: 40, width: 248 }}>
            <div
              style={{
                padding: "3px 8px 4px",
                fontSize: 10.5,
                fontWeight: 650,
                color: "var(--v2-ink-3)",
              }}
            >
              <T>Optical material</T>
            </div>
            {materialOptions.map((option) => (
              <button
                key={option.id}
                type="button"
                className="v2-popover-row"
                data-selected={appearance.material === option.id ? "true" : undefined}
                onClick={() => setV2Appearance({ material: option.id })}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <span
                    style={{
                      width: 11,
                      height: 11,
                      borderRadius: "50%",
                      background: option.swatch,
                      boxShadow: "var(--v2-aux-line)",
                    }}
                  />
                  {option.label}
                </span>
                {appearance.material === option.id ? (
                  <span style={{ fontSize: 10.5, color: "var(--v2-accent)" }}>
                    <T>Active</T>
                  </span>
                ) : null}
              </button>
            ))}

            <div className="v2-popover-divider" />

            <div className="v2-popover-row" style={{ cursor: "default" }}>
              <span>
                <T>Glass tier</T>
              </span>
              <div className="v2-seg">
                {(["t2", "t1", "t0"] as const satisfies ReadonlyArray<V2GlassTier>).map((tier) => (
                  <button
                    key={tier}
                    type="button"
                    className="v2-seg-item"
                    data-active={appearance.glassTier === tier ? "true" : undefined}
                    onClick={() => setV2Appearance({ glassTier: tier })}
                  >
                    {tier.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>

            <div className="v2-popover-row" style={{ cursor: "default" }}>
              <span>
                <T>Data source</T>
              </span>
              <div className="v2-seg">
                {dataModeOptions.map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    className="v2-seg-item"
                    data-active={activeSource === mode.id ? "true" : undefined}
                    onClick={() => setV2Appearance({ dataMode: mode.id })}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

function DirectoryThreadTree({
  thread,
  depth,
  selectedThreadId,
  childrenByParentId,
  expandedParents,
  selectedAncestors,
  hasSearchQuery,
  subtreeMatches,
  onSelectThread,
  onToggleExpand,
}: {
  readonly thread: V2ShowcaseThread;
  readonly depth: number;
  readonly selectedThreadId: string;
  readonly childrenByParentId: ReadonlyMap<string, ReadonlyArray<V2ShowcaseThread>>;
  readonly expandedParents: ReadonlySet<string>;
  readonly selectedAncestors: ReadonlySet<string>;
  readonly hasSearchQuery: boolean;
  readonly subtreeMatches: (threadId: string) => boolean;
  readonly onSelectThread: (threadId: string) => void;
  readonly onToggleExpand: (parentId: string) => void;
}) {
  const gt = useGT();
  const rawChildren = childrenByParentId.get(thread.id) ?? [];
  const visibleChildren = hasSearchQuery
    ? rawChildren.filter((child) => subtreeMatches(child.id))
    : rawChildren;
  const hasChildren = visibleChildren.length > 0;
  const isExpanded =
    hasChildren &&
    (expandedParents.has(thread.id) || selectedAncestors.has(thread.id) || hasSearchQuery);

  const focused = thread.id === selectedThreadId;
  const hasBeacons =
    !hasChildren &&
    ((thread.activeSubagents ?? 0) > 0 ||
      (thread.activeTerminals ?? 0) > 0 ||
      (thread.activeSideChats ?? 0) > 0);

  return (
    <div className="v2-sess-node">
      <div
        className="v2-sess-row-wrap"
        data-open={
          focused || thread.status === "running" || thread.status === "waiting" ? "true" : undefined
        }
        data-focused={focused ? "true" : undefined}
        data-child={depth > 0 ? "true" : undefined}
      >
        <button type="button" className="v2-sess-row" onClick={() => onSelectThread(thread.id)}>
          {depth > 0 ? (
            <span
              className="v2-child-kind-icon"
              data-kind={thread.childKind ?? (thread.isSideChat ? "side-chat" : "subtask")}
              aria-hidden
            >
              {thread.isSideChat || thread.childKind === "side-chat" ? (
                <MessageSquareIcon size={10.5} strokeWidth={1.7} />
              ) : thread.childKind === "subagent" ? (
                <GitBranchIcon size={10.5} strokeWidth={1.7} />
              ) : (
                <CornerDownRightIcon size={10.5} strokeWidth={1.7} />
              )}
            </span>
          ) : null}
          <span className="v2-dot" data-status={thread.status} />
          <span className="v2-sess-title">{thread.title}</span>
        </button>

        {hasChildren ? (
          <button
            type="button"
            className="v2-child-toggle"
            aria-expanded={isExpanded}
            aria-label={isExpanded ? gt("Collapse") : gt("Expand")}
            onClick={() => onToggleExpand(thread.id)}
          >
            {isExpanded ? (
              <ChevronDownIcon size={11} strokeWidth={1.8} />
            ) : (
              <ChevronRightIcon size={11} strokeWidth={1.8} />
            )}
            <span>{visibleChildren.length}</span>
          </button>
        ) : hasBeacons ? (
          <span className="v2-sess-beacons">
            {(thread.activeSubagents ?? 0) > 0 ? (
              <span className="v2-sess-beacon">
                <GitBranchIcon size={10} strokeWidth={1.7} aria-hidden />
                {thread.activeSubagents}
              </span>
            ) : null}
            {(thread.activeTerminals ?? 0) > 0 ? (
              <span className="v2-sess-beacon">
                <TerminalIcon size={10} strokeWidth={1.7} aria-hidden />
                {thread.activeTerminals}
              </span>
            ) : null}
            {(thread.activeSideChats ?? 0) > 0 ? (
              <span className="v2-sess-beacon">
                <MessageSquareIcon size={10} strokeWidth={1.7} aria-hidden />
                {thread.activeSideChats}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>

      {isExpanded && depth < 5 ? (
        <div className="v2-child-list" data-v2-child-list="true">
          {visibleChildren.map((child) => (
            <DirectoryThreadTree
              key={child.id}
              thread={child}
              depth={depth + 1}
              selectedThreadId={selectedThreadId}
              childrenByParentId={childrenByParentId}
              expandedParents={expandedParents}
              selectedAncestors={selectedAncestors}
              hasSearchQuery={hasSearchQuery}
              subtreeMatches={subtreeMatches}
              onSelectThread={onSelectThread}
              onToggleExpand={onToggleExpand}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
