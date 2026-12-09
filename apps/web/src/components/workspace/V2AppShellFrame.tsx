import { useAtomValue } from "@effect/atom-react";
import { useLocation, useRouter, type AnyRouter } from "@tanstack/react-router";
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { BackgroundThreadAnnouncer } from "~/components/BackgroundThreadAnnouncer";
import { isAppModalPage } from "~/components/sidebar/mainAppLocation";
import { isElectron } from "~/env";
import {
  releaseThreadUndoShortcut,
  threadUndoClaimsShortcut,
  undoLatestThreadAction,
} from "~/hooks/showThreadUndoNotice";
import {
  isRichTextBoldShortcut,
  isSidebarToggleShortcut,
  resolveShortcutCommand,
} from "~/keybindings";
import { isEditableFocused } from "~/lib/editableFocus";
import { isPreviewFocused } from "~/lib/previewFocus";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { isMacPlatform } from "~/lib/utils";
import { moveWorkspaceFocus } from "~/lib/workspaceFocus";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import {
  PanelAnimationSuppressionProvider,
  usePanelAnimationSettings,
  usePanelNavigationSuppression,
} from "~/panelAnimations";
import { selectActiveRightPanel, useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerCommands, registerMenuAction } from "~/shortcuts/dispatcher";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "~/terminalUiStateStore";
import { resolveThreadRouteRef } from "~/threadRoutes";
import { useWorkspaceLayoutStore } from "./workspaceLayoutStore";

const MACOS_TRAFFIC_LIGHTS_LEFT_INSET = "var(--desktop-window-controls-inset, 90px)";
const MODIFIER_KEYS = new Set(["Alt", "Control", "Meta", "Shift"]);

// Cache the synchronous fullscreen IPC read until subscription.
let windowFullscreenSnapshot: boolean | null = null;

// Module state so a held undo key survives archive navigation re-renders.
let heldUndoKey: string | null = null;

function macosDesktopBridge() {
  if (!isElectron || !isMacPlatform(navigator.platform)) return null;
  return window.desktopBridge ?? null;
}

function subscribeToWindowFullscreen(onChange: () => void): () => void {
  const bridge = macosDesktopBridge();
  if (
    typeof bridge?.getWindowFullscreenState !== "function" ||
    typeof bridge.onWindowFullscreenStateChange !== "function"
  ) {
    return () => {};
  }
  const unsubscribe = bridge.onWindowFullscreenStateChange((fullscreen) => {
    windowFullscreenSnapshot = fullscreen;
    onChange();
  });
  windowFullscreenSnapshot = bridge.getWindowFullscreenState();
  return () => {
    unsubscribe();
    windowFullscreenSnapshot = null;
  };
}

function readWindowFullscreen(): boolean {
  if (windowFullscreenSnapshot === null) {
    const getWindowFullscreenState = macosDesktopBridge()?.getWindowFullscreenState;
    windowFullscreenSnapshot =
      typeof getWindowFullscreenState === "function" ? getWindowFullscreenState() : false;
  }
  return windowFullscreenSnapshot;
}

function isKeybindingCaptureTarget(event: KeyboardEvent) {
  return event.target instanceof HTMLElement && event.target.closest("[data-keybinding-capture]");
}

function readRoutePanelsOpen(router: AnyRouter) {
  const routeThreadRef = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  if (!routeThreadRef) return { terminalOpen: false, previewOpen: false };
  return {
    terminalOpen: selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      routeThreadRef,
    ).terminalOpen,
    previewOpen:
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, routeThreadRef) ===
      "preview",
  };
}

function isV2DirectoryVisible(): boolean {
  if (useWorkspaceLayoutStore.getState().layout.directoryMode === "docked") return true;
  return document.querySelector('.v2-arc-drawer[data-open="true"]') !== null;
}

function registerNavigationHistoryCommands(router: AnyRouter): () => void {
  return registerCommands(
    {
      "navigation.back": (event) => {
        event.preventDefault();
        event.stopPropagation();
        window.history.back();
      },
      "navigation.forward": (event) => {
        event.preventDefault();
        event.stopPropagation();
        window.history.forward();
      },
    },
    {
      when: (event) => !isKeybindingCaptureTarget(event),
      context: () => readRoutePanelsOpen(router),
    },
  );
}

// Capture phase so F6 leaves widgets that swallow keys, such as the terminal.
function registerWorkspaceFocusCommands(router: AnyRouter): () => void {
  const move = (direction: 1 | -1) => (event: KeyboardEvent) => {
    if (event.isComposing) return false;
    event.preventDefault();
    event.stopPropagation();
    moveWorkspaceFocus(direction);
  };
  const disposers = [
    registerCommands(
      { "workspace.focusNext": move(1), "workspace.focusPrevious": move(-1) },
      {
        capture: true,
        when: (event) => !isKeybindingCaptureTarget(event),
        context: () => readRoutePanelsOpen(router),
      },
    ),
    registerMenuAction("workspace.focusNext", () => moveWorkspaceFocus(1, "panel")),
    registerMenuAction("workspace.focusPrevious", () => moveWorkspaceFocus(-1, "panel")),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

function registerPullRequestsEscapeCommand(router: AnyRouter): () => void {
  return registerCommands(
    {},
    {
      observe: (event, consumed) => {
        if (consumed || event.repeat || event.isComposing || event.key !== "Escape") return;
        if (router.state.location.pathname !== "/pull-requests") return;
        event.preventDefault();
        const activeElement = document.activeElement;
        if (activeElement instanceof HTMLElement) activeElement.blur();
        if (router.state.location.state.__TSR_index !== 0) {
          window.history.back();
          return;
        }
        void router.navigate({ to: "/" });
      },
    },
  );
}

function registerThreadUndoCommands(router: AnyRouter): () => void {
  const directoryShown = () => !isAppModalPage(router.state.location.pathname);
  const unregister = registerCommands(
    {},
    {
      capture: true,
      when: directoryShown,
      onKeyDown: (event) => {
        if (event.repeat) {
          if (event.code !== heldUndoKey) return false;
          event.preventDefault();
          event.stopPropagation();
          return true;
        }
        if (!MODIFIER_KEYS.has(event.key)) heldUndoKey = null;
        const command = resolveShortcutCommand(
          event,
          appAtomRegistry.get(primaryServerKeybindingsAtom),
          {
            context: {
              terminalFocus: isTerminalFocused(),
              previewFocus: isPreviewFocused(),
              ...readRoutePanelsOpen(router),
              editableFocus:
                isEditableFocused(event.target) &&
                !(isV2DirectoryVisible() && threadUndoClaimsShortcut()),
              modelPickerOpen: isModelPickerOpen(),
            },
          },
        );
        if (command !== "thread.undo") {
          if (!MODIFIER_KEYS.has(event.key)) releaseThreadUndoShortcut();
          return false;
        }
        if (isCommandPaletteOpen() || isModelPickerOpen()) return false;
        if (!undoLatestThreadAction()) return false;
        heldUndoKey = event.code;
        event.preventDefault();
        event.stopPropagation();
        return true;
      },
    },
  );
  const onInput = () => {
    if (directoryShown()) releaseThreadUndoShortcut();
  };
  window.addEventListener("input", onInput, true);
  return () => {
    unregister();
    window.removeEventListener("input", onInput, true);
  };
}

/** Keyboard and menu commands that live as long as the V2 app shell. */
function registerV2AppShellCommands(router: AnyRouter): () => void {
  const disposers = [
    registerThreadUndoCommands(router),
    registerNavigationHistoryCommands(router),
    registerWorkspaceFocusCommands(router),
    registerPullRequestsEscapeCommand(router),
    registerMenuAction("open-settings", () => {
      if (!/^\/settings(\/|$)/.test(router.state.location.pathname)) {
        void router.navigate({ to: "/settings" });
      }
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

function V2ShellCommandHost({ showSidebar }: { readonly showSidebar: boolean }) {
  const router = useRouter();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- window keydown and desktop menu subscription for Cmd/Ctrl+B directory toggle
  useEffect(() => {
    if (!showSidebar) return;
    const toggleDirectory = () => {
      useWorkspaceLayoutStore.getState().toggleDirectoryMode();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isKeybindingCaptureTarget(event)) return;
      if (
        isRichTextBoldShortcut(event, window.getSelection()) &&
        event.target instanceof HTMLElement &&
        event.target.closest('[data-composer-rich-text="true"]')
      ) {
        return;
      }
      if (
        !isSidebarToggleShortcut(event, keybindings, {
          context: {
            terminalFocus: isTerminalFocused(),
            previewFocus: isPreviewFocused(),
            ...readRoutePanelsOpen(router),
          },
        })
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      toggleDirectory();
    };

    window.addEventListener("keydown", onKeyDown, true);
    const unsubscribeMenu = window.desktopBridge?.onMenuAction((action) => {
      if (action === "sidebar.toggle" || action === "toggle-sidebar") {
        toggleDirectory();
      }
    });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unsubscribeMenu?.();
    };
  }, [keybindings, router, showSidebar]);

  const [shellCommandsRef] = useState(
    () => (node: HTMLDivElement | null) =>
      node === null ? undefined : registerV2AppShellCommands(router),
  );

  return <div ref={shellCommandsRef} className="hidden" data-v2-shell-commands="" />;
}

export interface V2AppShellFrameProps {
  readonly children: ReactNode;
  readonly showSidebar?: boolean;
}

/**
 * CoByte V2 global app shell frame replacing V1's AppSidebarLayout without
 * mounting SidebarProvider or legacy Sidebar chrome.
 */
export function V2AppShellFrame({ children, showSidebar = true }: V2AppShellFrameProps) {
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const pathname = useLocation({ select: (location) => location.pathname });
  const panelAnimationsSuppressed = usePanelNavigationSuppression(pathname);
  const routePanelAnimationsActive = panelAnimationsActive && !panelAnimationsSuppressed;
  const isMacosDesktop = isElectron && isMacPlatform(navigator.platform);
  const isWindowsDesktop = isElectron && !isMacosDesktop && /Win/i.test(navigator.platform);
  const isWindowFullscreen = useSyncExternalStore(
    subscribeToWindowFullscreen,
    readWindowFullscreen,
  );

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- syncs Electron platform and fullscreen classes on documentElement for V2 native titlebar safe zones
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("electron-macos", isMacosDesktop);
    root.classList.toggle("electron-windows", isWindowsDesktop);
    root.classList.toggle("electron-fullscreen", isWindowFullscreen);
    return () => {
      root.classList.remove("electron-macos", "electron-windows", "electron-fullscreen");
    };
  }, [isMacosDesktop, isWindowFullscreen, isWindowsDesktop]);

  const frameStyle = {
    "--panel-animation-duration": `${panelAnimationDurationMs}ms`,
    ...(isMacosDesktop && !isWindowFullscreen
      ? { "--workspace-controls-left": MACOS_TRAFFIC_LIGHTS_LEFT_INSET }
      : {}),
  } as CSSProperties;

  return (
    <PanelAnimationSuppressionProvider value={panelAnimationsSuppressed}>
      <div
        data-v2-app-shell-frame=""
        data-panel-animations={routePanelAnimationsActive ? "true" : "false"}
        className="flex h-dvh min-h-0 w-full overflow-hidden"
        style={frameStyle}
      >
        {children}
        <BackgroundThreadAnnouncer />
        <V2ShellCommandHost showSidebar={showSidebar} />
      </div>
    </PanelAnimationSuppressionProvider>
  );
}
