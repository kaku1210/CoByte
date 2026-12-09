import type { ContextMenuItem, EnvironmentId, PullRequestState } from "@cobyte/contracts";
import { msg } from "gt-react";
import { createElement, type ReactNode } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { m, type MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import type { RightPanelSurface } from "~/rightPanelStore";

export interface PullRequestTabStatus {
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
}

export type PullRequestTabStatusSeed = Pick<PullRequestTabStatus, "state" | "isDraft">;

export type PullRequestDetailTabSurface = Extract<
  RightPanelSurface,
  { kind: "pull-request" | "issue" }
>;

export interface PullRequestDetailTabDescriptor {
  readonly id: string;
  readonly kind: PullRequestDetailTabSurface["kind"];
  readonly label: string;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: string;
  readonly statusSeed?: PullRequestTabStatusSeed | undefined;
  readonly surface: PullRequestDetailTabSurface;
}

export interface PullRequestDetailTabStripProps {
  readonly open?: boolean | undefined;
  readonly maximized?: boolean | undefined;
  readonly widthStorageKey?: string | undefined;
  readonly defaultWidth?: number | undefined;
  readonly surfaces: readonly RightPanelSurface[];
  readonly environmentId: EnvironmentId | null;
  readonly activeSurfaceId: string | null;
  readonly pullRequestStatusSeeds?: Readonly<Record<string, PullRequestTabStatusSeed>> | undefined;
  readonly onActivate: (surface: RightPanelSurface) => void;
  readonly onCloseSurface: (surface: RightPanelSurface) => void;
  readonly onCloseOtherSurfaces?: ((surface: RightPanelSurface) => void) | undefined;
  readonly onCloseSurfacesToRight?: ((surface: RightPanelSurface) => void) | undefined;
  readonly onCloseAllSurfaces?: (() => void) | undefined;
  readonly onMoveSurface?: ((surfaceId: string, toIndex: number) => void) | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

export type SurfaceShortcutEvent = Pick<
  KeyboardEvent,
  "altKey" | "ctrlKey" | "defaultPrevented" | "isComposing" | "key" | "metaKey"
> &
  Partial<Pick<KeyboardEvent, "code" | "getModifierState">>;

function resolveDetailTabLabel(surface: RightPanelSurface, resolve: MessageResolver = m): string {
  switch (surface.kind) {
    case "pull-request":
      return `#${surface.number}`;
    case "issue":
      return /^\d+$/.test(surface.key) ? `#${surface.key}` : surface.key;
    case "diff":
      return resolve(msg("Diff"));
    case "files":
      return resolve(msg("Files"));
    case "file":
      return surface.relativePath.slice(
        Math.max(surface.relativePath.lastIndexOf("/"), surface.relativePath.lastIndexOf("\\")) + 1,
      );
    case "terminal":
      return resolve(msg("Terminal"));
    case "pull-requests":
      return resolve(msg("Linked items"));
    case "collaboration":
      return resolve(msg("Collaboration"));
    case "device":
      return surface.title ?? surface.target?.name ?? resolve(msg("Device"));
    case "thread":
      return resolve(msg("Thread"));
    case "linked-thread":
      return resolve(msg("Thread on {label}", { label: surface.label }));
    case "preview":
      return resolve(msg("Browser"));
  }
}

type DetailTabContextMenuAction = "close" | "close-others" | "close-to-right" | "close-all";

function dotColorForPullRequestSeed(seed: PullRequestTabStatusSeed | undefined): string {
  if (!seed) return "var(--dot-idle)";
  if (seed.state === "merged") return "var(--sidechat-violet)";
  if (seed.state === "closed") return "var(--danger)";
  return seed.isDraft ? "var(--ink-3)" : "var(--ok)";
}

/**
 * Lightweight frameless V2 inline tab strip for Pull Requests and Issues detail
 * surfaces, replacing legacy RightPanelTabs without V1 drawer/shell chrome.
 */
export function FramelessDetailTabStrip({
  open = true,
  maximized = false,
  surfaces,
  activeSurfaceId,
  pullRequestStatusSeeds,
  onActivate,
  onCloseSurface,
  onCloseOtherSurfaces,
  onCloseSurfacesToRight,
  onCloseAllSurfaces,
  className,
  children,
}: PullRequestDetailTabStripProps): ReactNode {
  if (!open) return null;

  const showContextMenu = async (
    event: React.MouseEvent<HTMLElement>,
    surface: RightPanelSurface,
    index: number,
  ) => {
    const api = readLocalApi();
    if (!api) return;
    event.preventDefault();
    const items: ContextMenuItem<DetailTabContextMenuAction>[] = [
      { id: "close", label: m(msg("Close")) },
      ...(onCloseOtherSurfaces
        ? [
            {
              id: "close-others" as const,
              label: m(msg("Close others")),
              disabled: surfaces.length <= 1,
            },
          ]
        : []),
      ...(onCloseSurfacesToRight
        ? [
            {
              id: "close-to-right" as const,
              label: m(msg("Close tabs to the right")),
              disabled: index >= surfaces.length - 1,
            },
          ]
        : []),
      ...(onCloseAllSurfaces
        ? [{ id: "close-all" as const, label: m(msg("Close all")), separatorBefore: true }]
        : []),
    ];
    const clicked = await api.contextMenu.show(
      items,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    if (clicked === "close") onCloseSurface(surface);
    else if (clicked === "close-others") onCloseOtherSurfaces?.(surface);
    else if (clicked === "close-to-right") onCloseSurfacesToRight?.(surface);
    else if (clicked === "close-all") onCloseAllSurfaces?.();
  };

  const tabStrip = createElement(
    "div",
    {
      role: "tablist",
      "aria-label": m(msg("Open detail tabs")),
      "data-v2-detail-tab-strip": "",
      className:
        "flex h-9 shrink-0 items-center gap-1 overflow-x-auto px-2.5 select-none bg-(--v2-pg-bg-1,var(--background))",
    },
    surfaces.map((surface, index) => {
      const active = surface.id === activeSurfaceId;
      const label = resolveDetailTabLabel(surface);
      const seed =
        surface.kind === "pull-request" ? pullRequestStatusSeeds?.[surface.id] : undefined;
      return createElement(
        "div",
        {
          key: surface.id,
          role: "tab",
          "aria-selected": active,
          "data-active": active ? "true" : undefined,
          onContextMenu: (event: React.MouseEvent<HTMLDivElement>) => {
            void showContextMenu(event, surface, index);
          },
          className: cn(
            "group/detail-tab inline-flex h-7 max-w-44 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors",
            active
              ? "bg-(--pill-on) text-(--pill-on-ink) shadow-(--pill-on-glow) font-semibold"
              : "text-(--tab-off) hover:bg-(--row-hover) hover:text-(--ink)",
          ),
        },
        surface.kind === "pull-request"
          ? createElement("span", {
              "aria-hidden": true,
              className: "size-1.5 shrink-0 rounded-full",
              style: { backgroundColor: dotColorForPullRequestSeed(seed) },
            })
          : null,
        createElement(
          "button",
          {
            type: "button",
            onClick: () => onActivate(surface),
            className: "min-w-0 truncate bg-transparent text-left outline-none cursor-pointer",
          },
          label,
        ),
        createElement(
          "button",
          {
            type: "button",
            "aria-label": m(msg("Close {label}", { label })),
            onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
              event.stopPropagation();
              onCloseSurface(surface);
            },
            className:
              "ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full opacity-0 transition-opacity hover:bg-(--row-hover) group-hover/detail-tab:opacity-100 focus-visible:opacity-100 cursor-pointer",
          },
          "×",
        ),
      );
    }),
  );

  return createElement(
    "section",
    {
      "data-v2-detail-pane": "",
      "data-maximized": maximized ? "true" : undefined,
      className: cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden bg-(--v2-pg-bg,var(--background))",
        maximized ? "flex-1" : "w-1/2 min-w-[360px] shrink-0",
        className,
      ),
    },
    surfaces.length > 0 ? tabStrip : null,
    createElement("div", { className: "flex min-h-0 flex-1 flex-col overflow-hidden" }, children),
  );
}
