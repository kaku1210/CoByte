import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Columns2Icon,
  FileDiffIcon,
  GitBranchIcon,
  Link2Icon,
  MessageSquareIcon,
  PaletteIcon,
  PanelLeftCloseIcon,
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

export interface V2DirectoryPaneProps {
  readonly projects: ReadonlyArray<V2ShowcaseProject>;
  readonly threads: ReadonlyArray<V2ShowcaseThread>;
  readonly selectedThreadId: string;
  readonly activeSource: "live" | "showcase";
  readonly hasLiveData: boolean;
  readonly connectedEnvironmentCount: number;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onSelectThread: (threadId: string) => void;
  readonly onCreateDraft: () => void;
  readonly onCollapse: () => void;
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
  onSelectThread,
  onCreateDraft,
  onCollapse,
  onOpenConnect,
}: V2DirectoryPaneProps) {
  const gt = useGT();
  const appearance = useV2Appearance();
  const [query, setQuery] = useState("");
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(() => new Set());
  const [materialMenuOpen, setMaterialMenuOpen] = useState(false);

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
  const filteredThreads = trimmedQuery
    ? threads.filter((thread) => thread.title.toLowerCase().includes(trimmedQuery))
    : threads;

  const toggleProject = (projectId: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const groups = projects
    .map((project) => ({
      project,
      items: filteredThreads.filter((thread) => thread.projectId === project.id),
    }))
    .filter((group) => group.items.length > 0 || !trimmedQuery);

  const orphanThreads = filteredThreads.filter(
    (thread) => !projects.some((project) => project.id === thread.projectId),
  );

  return (
    <aside className="v2-dir" data-v2-directory="true">
      {/* 36px drag-region top bar: Search pill + New + hover collapse */}
      <div className="v2-dir-top v2-drag">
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
        <button
          type="button"
          className="v2-icon-btn v2-dir-collapse-btn"
          aria-label={gt("Collapse sidebar")}
          onClick={onCollapse}
        >
          <PanelLeftCloseIcon size={13.5} strokeWidth={1.65} />
        </button>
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
                    <DirectorySessionRow
                      key={thread.id}
                      thread={thread}
                      focused={thread.id === selectedThreadId}
                      onSelect={() => onSelectThread(thread.id)}
                    />
                  ))
                : null}
            </div>
          );
        })}

        {orphanThreads.length > 0 ? (
          <div className="v2-proj-group">
            {orphanThreads.map((thread) => (
              <DirectorySessionRow
                key={thread.id}
                thread={thread}
                focused={thread.id === selectedThreadId}
                onSelect={() => onSelectThread(thread.id)}
              />
            ))}
          </div>
        ) : null}
      </div>

      {/* 36px bottom rail: Archive + connect + M1 material switcher + 4 monochrome ghost icons */}
      <div className="v2-dir-foot" style={{ position: "relative" }}>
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
            onClick={() => setMaterialMenuOpen((open) => !open)}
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
            onClick={() => setMaterialMenuOpen((open) => !open)}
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

function DirectorySessionRow({
  thread,
  focused,
  onSelect,
}: {
  readonly thread: V2ShowcaseThread;
  readonly focused: boolean;
  readonly onSelect: () => void;
}) {
  const hasBeacons =
    (thread.activeSubagents ?? 0) > 0 ||
    (thread.activeTerminals ?? 0) > 0 ||
    (thread.activeSideChats ?? 0) > 0;

  return (
    <button
      type="button"
      className="v2-sess-row"
      data-open={
        focused || thread.status === "running" || thread.status === "waiting" ? "true" : undefined
      }
      data-focused={focused ? "true" : undefined}
      onClick={onSelect}
    >
      <span className="v2-dot" data-status={thread.status} />
      <span className="v2-sess-title">{thread.title}</span>
      {hasBeacons ? (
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
    </button>
  );
}
