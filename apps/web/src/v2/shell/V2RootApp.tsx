import { T, useGT } from "gt-react";
import { Link2Icon, PanelLeftOpenIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { connectPairing as connectPairingAtom } from "~/connection/onboarding";
import { isElectron } from "~/env";
import { isMacPlatform } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { parsePairingUrlFields } from "~/components/settings/ConnectionsSettings.logic";
import { V2Composer } from "../composer/V2Composer";
import type { V2ShowcaseMessageItem } from "../data/showcaseData";
import { useV2WorkspaceData } from "../data/useV2WorkspaceData";
import { V2DirectoryPane } from "../directory/V2DirectoryPane";
import { V2MessageStream } from "../session/V2MessageStream";
import { V2SessionHeader } from "../session/V2SessionHeader";
import { setV2Appearance, useV2Appearance } from "../state/appearanceStore";
import { closeV2Popover, getV2ActivePopover, useV2ActivePopover } from "../state/popoverStore";

export function V2RootApp() {
  const gt = useGT();
  const appearance = useV2Appearance();
  const activePopover = useV2ActivePopover();
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [directoryCollapsed, setDirectoryCollapsed] = useState(false);
  const [arcDrawerOpen, setArcDrawerOpen] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [localPreviewMessages, setLocalPreviewMessages] = useState<
    Readonly<Record<string, ReadonlyArray<V2ShowcaseMessageItem>>>
  >({});
  const [connectOpen, setConnectOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const arcCloseTimerRef = useRef<number | null>(null);

  const clearArcCloseTimer = () => {
    if (arcCloseTimerRef.current !== null) {
      window.clearTimeout(arcCloseTimerRef.current);
      arcCloseTimerRef.current = null;
    }
  };

  const openArcDrawer = () => {
    clearArcCloseTimer();
    setArcDrawerOpen(true);
  };

  const closeArcDrawer = () => {
    clearArcCloseTimer();
    setArcDrawerOpen(false);
    if (getV2ActivePopover() === "appearance") {
      closeV2Popover();
    }
  };

  const scheduleCloseArcDrawer = () => {
    clearArcCloseTimer();
    arcCloseTimerRef.current = window.setTimeout(() => {
      arcCloseTimerRef.current = null;
      setArcDrawerOpen(false);
      if (getV2ActivePopover() === "appearance") {
        closeV2Popover();
      }
    }, 180);
  };

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- clears pending hover-close timer on unmount
  useEffect(
    () => () => {
      if (arcCloseTimerRef.current !== null) {
        window.clearTimeout(arcCloseTimerRef.current);
        arcCloseTimerRef.current = null;
      }
    },
    [],
  );

  const workspace = useV2WorkspaceData(appearance.dataMode, selectedThreadId);
  const activeThread = workspace.selectedThread;
  const activeItems = [
    ...workspace.selectedItems,
    ...(localPreviewMessages[activeThread.id] ?? []),
  ];

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- mirrors desktop platform onto documentElement for CSS safe-zone selectors
  useEffect(() => {
    const root = document.documentElement;
    const mac = isElectron && isMacPlatform(navigator.platform);
    const win = isElectron && !mac && /Win/i.test(navigator.platform);
    root.classList.toggle("electron-macos", mac);
    root.classList.toggle("electron-windows", win);
    return () => {
      root.classList.remove("electron-macos", "electron-windows");
    };
  }, []);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- unified click-outside and Escape dismissal for all V2 popovers
  useEffect(() => {
    if (activePopover === null && !arcDrawerOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (activePopover !== null && !target.closest('[data-v2-popover-root="true"]')) {
        closeV2Popover();
      }
      if (arcDrawerOpen && !target.closest(".v2-arc-drawer") && !target.closest(".v2-orb-rail")) {
        setArcDrawerOpen(false);
        if (getV2ActivePopover() === "appearance") {
          closeV2Popover();
        }
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (getV2ActivePopover() !== null) {
        closeV2Popover();
        return;
      }
      if (arcDrawerOpen) {
        setArcDrawerOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [activePopover, arcDrawerOpen]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- global window shortcut listener for V2 M1 navigation
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "b") {
        event.preventDefault();
        setDirectoryCollapsed((cur) => !cur);
        setArcDrawerOpen(false);
        closeV2Popover();
        return;
      }
      if (
        event.key === "/" &&
        !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
      ) {
        event.preventDefault();
        setDirectoryCollapsed(false);
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handlePreviewSubmit = (text: string) => {
    const nextItem: V2ShowcaseMessageItem = {
      id: `preview-${Date.now()}`,
      kind: "user",
      text,
    };
    setLocalPreviewMessages((prev) => ({
      ...prev,
      [activeThread.id]: [...(prev[activeThread.id] ?? []), nextItem],
    }));
  };

  const handleCreateDraft = () => {
    setV2Appearance({ dataMode: "showcase" });
    setSelectedThreadId("demo-new-draft");
  };

  const renderDirectory = (isFloatingDrawer: boolean) => (
    <V2DirectoryPane
      projects={workspace.projects}
      threads={workspace.threads}
      selectedThreadId={activeThread.id}
      activeSource={workspace.activeSource}
      hasLiveData={workspace.hasLiveData}
      connectedEnvironmentCount={workspace.connectedEnvironmentCount}
      searchInputRef={searchInputRef}
      isFloatingDrawer={isFloatingDrawer}
      onSelectThread={(threadId) => {
        setSelectedThreadId(threadId);
      }}
      onCreateDraft={handleCreateDraft}
      onCollapse={() => {
        closeV2Popover();
        setDirectoryCollapsed(true);
        setArcDrawerOpen(false);
      }}
      onPin={() => {
        closeArcDrawer();
        setDirectoryCollapsed(false);
      }}
      onOpenConnect={() => setConnectOpen(true)}
    />
  );

  return (
    <div
      data-v2-root="true"
      data-material={appearance.material}
      data-glass-tier={appearance.glassTier}
    >
      <div className="v2-ambient" aria-hidden />
      <div className="v2-grain" aria-hidden />

      <div className="v2-frame">
        <div className="v2-canvas">
          {!directoryCollapsed ? renderDirectory(false) : null}

          {directoryCollapsed ? (
            <>
              <div
                className="v2-orb-rail v2-no-drag"
                data-hidden={arcDrawerOpen ? "true" : undefined}
              >
                <button
                  type="button"
                  className="v2-arc-orb"
                  aria-label={gt("Expand sidebar")}
                  onMouseEnter={openArcDrawer}
                  onMouseLeave={scheduleCloseArcDrawer}
                  onFocus={openArcDrawer}
                  onClick={() => {
                    clearArcCloseTimer();
                    setDirectoryCollapsed(false);
                    setArcDrawerOpen(false);
                  }}
                >
                  <PanelLeftOpenIcon size={15} strokeWidth={1.7} />
                </button>
              </div>
              <div
                className="v2-arc-drawer"
                data-open={arcDrawerOpen ? "true" : "false"}
                onMouseEnter={openArcDrawer}
                onMouseLeave={scheduleCloseArcDrawer}
              >
                {renderDirectory(true)}
              </div>
            </>
          ) : null}

          <section
            className="v2-session-col"
            data-side-chat={activeThread.isSideChat ? "true" : undefined}
          >
            <V2SessionHeader thread={activeThread} />

            <V2MessageStream
              items={activeItems}
              isDraft={activeThread.isDraft === true}
              onPopulateComposer={setDraftText}
            />

            <V2Composer
              thread={activeThread}
              draftText={draftText}
              onChangeDraft={setDraftText}
              onPreviewSubmit={handlePreviewSubmit}
            />
          </section>

          {connectOpen ? <V2ConnectModal onClose={() => setConnectOpen(false)} /> : null}
        </div>
      </div>
    </div>
  );
}

function V2ConnectModal({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const [host, setHost] = useState("http://127.0.0.1:3773");
  const [pairingCode, setPairingCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleHostChange = (value: string) => {
    const parsed = parsePairingUrlFields(value);
    if (parsed) {
      setHost(parsed.host);
      setPairingCode(parsed.pairingCode);
      return;
    }
    setHost(value);
  };

  const handleConnect = async () => {
    if (!host.trim() || !pairingCode.trim()) {
      setError(gt("Enter a backend host and pairing code."));
      return;
    }
    setBusy(true);
    setError(null);
    const result = await connectPairing({
      host: host.trim(),
      pairingCode: pairingCode.trim(),
    });
    setBusy(false);
    if (result._tag === "Success") {
      setV2Appearance({ dataMode: "live" });
      onClose();
    } else {
      setError(gt("Could not connect. Check the host and pairing code."));
    }
  };

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 70,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(5, 8, 16, 0.36)",
        backdropFilter: "blur(6px)",
      }}
      onClick={onClose}
    >
      <div
        className="v2-popover"
        style={{
          position: "relative",
          width: 360,
          padding: 16,
          gap: 10,
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              fontSize: 13,
              fontWeight: 650,
            }}
          >
            <Link2Icon size={14} strokeWidth={1.7} />
            <span>
              <T>Connect environment</T>
            </span>
          </span>
          <button type="button" className="v2-icon-btn" aria-label={gt("Close")} onClick={onClose}>
            <XIcon size={14} strokeWidth={1.7} />
          </button>
        </div>

        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
          <span style={{ color: "var(--v2-ink-2)" }}>
            <T>Address</T>
          </span>
          <input
            type="text"
            value={host}
            onChange={(event) => handleHostChange(event.currentTarget.value)}
            style={{
              height: 30,
              padding: "0 10px",
              borderRadius: 8,
              border: "none",
              outline: "none",
              background: "var(--v2-composer-bg)",
              boxShadow: "var(--v2-aux-line)",
              color: "var(--v2-ink)",
              fontFamily: "var(--v2-font-mono)",
              fontSize: 12,
            }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
          <span style={{ color: "var(--v2-ink-2)" }}>
            <T>Pairing code</T>
          </span>
          <input
            type="text"
            value={pairingCode}
            onChange={(event) => setPairingCode(event.currentTarget.value)}
            placeholder={gt("Pairing code")}
            style={{
              height: 30,
              padding: "0 10px",
              borderRadius: 8,
              border: "none",
              outline: "none",
              background: "var(--v2-composer-bg)",
              boxShadow: "var(--v2-aux-line)",
              color: "var(--v2-ink)",
              fontFamily: "var(--v2-font-mono)",
              fontSize: 12,
            }}
          />
        </label>

        {error ? <div style={{ fontSize: 11.5, color: "var(--v2-danger)" }}>{error}</div> : null}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 4 }}>
          <button type="button" className="v2-pill-btn" onClick={onClose}>
            <T>Cancel</T>
          </button>
          <button
            type="button"
            className="v2-pill-btn"
            data-tone="primary"
            disabled={busy}
            onClick={() => void handleConnect()}
          >
            {busy ? <T>Connecting…</T> : <T>Connect</T>}
          </button>
        </div>
      </div>
    </div>
  );
}
