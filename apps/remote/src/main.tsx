import { render } from "preact";
import { signal, batch } from "@preact/signals";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  PushPermissionState,
  RemoteDeepLinkTarget,
  RemoteUiModuleId,
} from "@cobyte/surface-bridge";
import { Panel, ModuleFrame, isHighRiskCard, type ModuleBridgeData } from "./Panel";
import { Timeline, isInsideHorizontalScroll } from "./Timeline";
import { receivedMedia, requestMediaBlob } from "./AttachmentView";
import { clearOfflineShell, enableOfflineShell } from "./offline";
import {
  forgetHostPushOwnership,
  getNotificationPermission,
  listenServiceWorkerDeepLinks,
  readInitialDeepLink,
  subscribeBrowserPush,
  unsubscribeBrowserPush,
} from "./push";
import {
  emptyThread,
  emptyShell,
  type Action,
  type Card,
  type Command,
  type ConnectionStatus,
  type HostPushConfig,
  type HostSummary,
  type LoadedModule,
  type Message,
  type Notice,
  type RemoteModuleItem,
  type Thread,
  type Tier,
} from "./model";
import {
  EMPTY_STAGE_STRIP_STATE,
  clearAllStageStripStorage,
  deriveRemoteStageStripItems,
  readHostStageStripState,
  recordStageStripSelection,
  removeHostStageStripState,
  resolveReconnectThreadId,
  toggleStageStripPin,
  writeHostStageStripState,
  type RemoteStageStripItem,
  type RemoteStageStripPersistedState,
} from "./stageStrip";
import "./style.css";

let fragment = location.hash.slice(1);
if (location.hash) history.replaceState(null, "", location.pathname + location.search);

const hasInvite = signal(Boolean(fragment));
const paired = signal(false);
const busy = signal(false);
const switchingHost = signal(false);
const sas = signal("");
const sasHostLabel = signal("");
const sasKeyReplaced = signal(false);
const error = signal("");
const tier = signal<Tier>(matchMedia("(max-width: 720px)").matches ? 1 : 0);
const theme = signal<"light" | "dark">("light");
const hosts = signal<HostSummary[]>([]);
const hostsLoaded = signal(false);
const activeHost = signal<HostSummary | null>(null);
const shell = signal(emptyShell);
const selected = signal<string | null>(null);
const project = signal("");
const status = signal<ConnectionStatus>("Idle");
const thread = signal<Thread>(emptyThread);
const outbox = signal<Command[]>([]);
const modules = signal<RemoteModuleItem[]>([]);
const activeModule = signal<LoadedModule | null>(null);
const openPanel = signal(false);
const addingHost = signal(false);
const composerDraft = signal("");
const pendingDeepLink = signal<RemoteDeepLinkTarget | null>(readInitialDeepLink());
const focusedRequestId = signal<string | null>(null);
const pushPermission = signal<PushPermissionState>(getNotificationPermission());
const pushConfig = signal<HostPushConfig>({
  supported: false,
  vapidPublicKey: null,
  subscribed: false,
  privacyMode: "redacted",
});
const pushNote = signal("");
const hostAccess = signal<"read" | "chat">("chat");
const stageStripState = signal<RemoteStageStripPersistedState>(EMPTY_STAGE_STRIP_STATE);

// Keep iPhone Safari / PWA layout pinned cleanly above the virtual keyboard without CLS.
if (typeof window !== "undefined" && window.visualViewport) {
  const vv = window.visualViewport;
  const syncViewport = () => {
    const height = Math.round(vv.height);
    const kbOpen = window.innerHeight - vv.height > 120;
    document.documentElement.dataset.kb = kbOpen ? "open" : "closed";
    if (kbOpen) {
      document.documentElement.style.setProperty("--vvh", `${height}px`);
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    } else {
      document.documentElement.style.removeProperty("--vvh");
    }
  };
  vv.addEventListener("resize", syncViewport, { passive: true });
  vv.addEventListener("scroll", syncViewport, { passive: true });
}

let worker: Worker | undefined;
let expireTimer: number | undefined;
let nextFrame = 0;
let pendingThread: Thread | undefined;
let lastCommit = 0;
let deadline = 0;
const pendingDraftClears = new Map<
  string,
  { hostId: string; threadId: string; clearQuote: () => void }
>();
const stageStripByHost = new Map<string, RemoteStageStripPersistedState>();
let hasAttemptedReconnectTakeover = false;

function clearStageStripMemory(hostId?: string) {
  if (!hostId) {
    stageStripByHost.clear();
    stageStripState.value = EMPTY_STAGE_STRIP_STATE;
    hasAttemptedReconnectTakeover = false;
    return;
  }
  stageStripByHost.delete(hostId);
  if (activeHost.value?.hostId === hostId) {
    stageStripState.value = EMPTY_STAGE_STRIP_STATE;
  }
}

function commitStageStripState(next: RemoteStageStripPersistedState) {
  stageStripState.value = next;
  const hostId = activeHost.value?.hostId;
  if (!hostId) return;
  stageStripByHost.set(hostId, next);
  writeHostStageStripState(hostId, next, tier.value);
}

function loadStageStripForHost(hostId: string, hostTier: Tier) {
  const next =
    hostTier === 0
      ? (stageStripByHost.get(hostId) ?? EMPTY_STAGE_STRIP_STATE)
      : readHostStageStripState(hostId, hostTier);
  stageStripByHost.set(hostId, next);
  stageStripState.value = next;
  hasAttemptedReconnectTakeover = false;
}

function toggleStagePin(threadId: string) {
  commitStageStripState(toggleStageStripPin(stageStripState.value, threadId));
}

function draftKey(hostId: string | undefined, threadId: string): string {
  return `${hostId ?? ""}\0${threadId}`;
}

function clearHostDrafts(hostId?: string) {
  if (!hostId) {
    draftsByThread.clear();
    return;
  }
  const prefix = `${hostId}\0`;
  for (const key of Array.from(draftsByThread.keys())) {
    if (key.startsWith(prefix)) draftsByThread.delete(key);
  }
}

function applyTheme(next: "light" | "dark") {
  theme.value = next;
  document.documentElement.dataset.theme = next;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", next === "dark" ? "#0f171d" : "#152c38");
}

function drive(action: Action) {
  if (!worker) {
    worker = new Worker(new URL("./remote.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<Notice>) => receive(e.data);
    worker.onerror = () => {
      busy.value = false;
      switchingHost.value = false;
      error.value = "The secure worker could not complete the request.";
    };
  }
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Web Worker postMessage does not accept a targetOrigin argument
  worker.postMessage(action);
}

function activity() {
  if (!worker) return;
  if (deadline && Date.now() >= deadline) {
    lock("Locked after 15 minutes of inactivity.");
    return;
  }
  deadline = Date.now() + 15 * 60 * 1000;
  clearTimeout(expireTimer);
  expireTimer = window.setTimeout(
    () => lock("Locked after 15 minutes of inactivity."),
    15 * 60 * 1000,
  );
}

function clearFrame() {
  cancelAnimationFrame(nextFrame);
  nextFrame = 0;
  pendingThread = undefined;
}

function clearActiveConversationView() {
  clearFrame();
  pendingDraftClears.clear();
  hasAttemptedReconnectTakeover = false;
  batch(() => {
    shell.value = emptyShell;
    thread.value = emptyThread;
    outbox.value = [];
    modules.value = [];
    activeModule.value = null;
    selected.value = null;
    project.value = "";
    openPanel.value = false;
    composerDraft.value = "";
    focusedRequestId.value = null;
    pushNote.value = "";
    hostAccess.value = "chat";
  });
}

function switchHost(hostId: string) {
  if (!hostId || activeHost.value?.hostId === hostId) return;
  clearActiveConversationView();
  switchingHost.value = true;
  busy.value = true;
  error.value = "";
  drive({ type: "host.switch", hostId });
  activity();
}

function lock(reason: string) {
  worker?.terminate();
  worker = undefined;
  fragment = "";
  deadline = 0;
  clearTimeout(expireTimer);
  clearFrame();
  // Always clear in-memory drafts on lock so private or locked drafts cannot leak to another host or user.
  clearHostDrafts();
  clearStageStripMemory();
  pendingDraftClears.clear();
  batch(() => {
    paired.value = false;
    busy.value = false;
    switchingHost.value = false;
    hasInvite.value = false;
    sas.value = "";
    sasHostLabel.value = "";
    sasKeyReplaced.value = false;
    activeHost.value = null;
    shell.value = emptyShell;
    thread.value = emptyThread;
    outbox.value = [];
    modules.value = [];
    activeModule.value = null;
    selected.value = null;
    project.value = "";
    openPanel.value = false;
    addingHost.value = false;
    composerDraft.value = "";
    focusedRequestId.value = null;
    status.value = "Idle";
    error.value = reason;
  });
}

function select(id: string | null) {
  clearFrame();
  hasAttemptedReconnectTakeover = true;
  thread.value = emptyThread;
  selected.value = id;
  const hostId = activeHost.value?.hostId;
  if (id) {
    const meta = shell.value.threads.find((t) => t.id === id);
    commitStageStripState(recordStageStripSelection(stageStripState.value, id, meta?.updatedAtMs));
  }
  composerDraft.value = id ? (draftsByThread.get(draftKey(hostId, id)) ?? "") : "";
  openPanel.value = false;
  if (!id) focusedRequestId.value = null;
  drive({ type: "select", id, ...(hostId ? { hostId } : {}) });
}

function applyDeepLinkIfReady() {
  const target = pendingDeepLink.value;
  if (!target || !paired.value || switchingHost.value) return;
  if (target.hostId) {
    if (activeHost.value?.hostId !== target.hostId) {
      if (!hostsLoaded.value) return;
      if (hosts.value.some((h) => h.hostId === target.hostId)) {
        switchHost(target.hostId);
        return;
      }
      pendingDeepLink.value = null;
      error.value = "Target host from notification is not paired on this browser.";
      return;
    }
  }
  if (target.view === "plugins") {
    openPanel.value = true;
    pendingDeepLink.value = null;
    return;
  }
  if (target.threadId) {
    if (!shell.value.threads.some((t) => t.id === target.threadId)) return;
    if (selected.value !== target.threadId) {
      select(target.threadId);
    }
    if (target.view === "approval" || target.requestId) {
      focusedRequestId.value = target.requestId ?? "__first_approval__";
    }
    pendingDeepLink.value = null;
  }
}

function applyThread(time: number) {
  if (time - lastCommit < 32) {
    nextFrame = requestAnimationFrame(applyThread);
    return;
  }
  nextFrame = 0;
  lastCommit = time;
  if (pendingThread) {
    thread.value = pendingThread;
    pendingThread = undefined;
  }
}

function receive(msg: Notice) {
  switch (msg.type) {
    case "sas":
      busy.value = false;
      switchingHost.value = false;
      sas.value = msg.value;
      sasHostLabel.value = msg.hostLabel;
      sasKeyReplaced.value = Boolean(msg.keyReplaced);
      addingHost.value = false;
      paired.value = false;
      activity();
      break;
    case "paired":
      clearActiveConversationView();
      batch(() => {
        paired.value = true;
        busy.value = false;
        switchingHost.value = false;
        tier.value = msg.tier;
        activeHost.value = msg.host;
        sas.value = "";
        sasHostLabel.value = "";
        sasKeyReplaced.value = false;
        addingHost.value = false;
        error.value = "";
      });
      loadStageStripForHost(msg.host.hostId, msg.tier);
      fragment = "";
      drive({ type: "visible", active: !document.hidden });
      activity();
      if (msg.tier > 0) {
        void enableOfflineShell().catch(() => {
          error.value = "Offline app storage unavailable.";
        });
      }
      applyDeepLinkIfReady();
      break;
    case "hosts":
      batch(() => {
        hosts.value = msg.items;
        hostsLoaded.value = true;
        if (!paired.value) busy.value = false;
      });
      applyDeepLinkIfReady();
      break;
    case "host.removed":
      clearHostDrafts(msg.hostId);
      clearStageStripMemory(msg.hostId);
      removeHostStageStripState(msg.hostId);
      forgetHostPushOwnership(msg.hostId);
      batch(() => {
        hosts.value = msg.items;
        hostsLoaded.value = true;
        busy.value = false;
        switchingHost.value = false;
      });
      applyDeepLinkIfReady();
      break;
    case "shell":
      shell.value = msg.value;
      if (selected.value && !msg.value.threads.some((t) => t.id === selected.value)) select(null);
      applyDeepLinkIfReady();
      if (
        !hasAttemptedReconnectTakeover &&
        !selected.value &&
        !pendingDeepLink.value &&
        msg.value.threads.length > 0
      ) {
        hasAttemptedReconnectTakeover = true;
        const reconnectId = resolveReconnectThreadId(msg.value.threads, stageStripState.value);
        if (reconnectId) select(reconnectId);
      } else if (selected.value) {
        const currentRow = msg.value.threads.find((t) => t.id === selected.value);
        if (
          currentRow &&
          !currentRow.running &&
          typeof currentRow.updatedAtMs === "number" &&
          currentRow.updatedAtMs > (stageStripState.value.seenCompletedAtById?.[currentRow.id] ?? 0)
        ) {
          commitStageStripState(
            recordStageStripSelection(stageStripState.value, currentRow.id, currentRow.updatedAtMs),
          );
        }
      }
      break;
    case "thread":
      if (msg.id === selected.value) {
        pendingThread = msg.value;
        if (!nextFrame) nextFrame = requestAnimationFrame(applyThread);
      }
      break;
    case "outbox":
      outbox.value = msg.items;
      break;
    case "outbox.enqueued": {
      const clearEntry = pendingDraftClears.get(msg.commandId);
      pendingDraftClears.delete(msg.commandId);
      if (clearEntry) {
        draftsByThread.delete(draftKey(clearEntry.hostId, clearEntry.threadId));
        if (
          activeHost.value?.hostId === clearEntry.hostId &&
          selected.value === clearEntry.threadId
        ) {
          composerDraft.value = "";
          clearEntry.clearQuote();
        }
      }
      break;
    }
    case "outbox.rejected":
      pendingDraftClears.delete(msg.commandId);
      outbox.value = outbox.value.filter((item) => item.args.commandId !== msg.commandId);
      error.value = msg.message;
      break;
    case "status":
      status.value = msg.value;
      break;
    case "media":
      receivedMedia(msg);
      break;
    case "modules":
      modules.value = msg.items;
      break;
    case "module":
      activeModule.value = msg.loaded;
      busy.value = false;
      break;
    case "push":
      pushConfig.value = msg.config;
      if (msg.note) pushNote.value = msg.note;
      break;
    case "access":
      hostAccess.value = msg.value;
      break;
    case "locked":
      lock(msg.reason);
      break;
    case "error":
      busy.value = false;
      switchingHost.value = false;
      error.value = msg.message;
      break;
  }
}

for (const event of ["pointerdown", "keydown"])
  addEventListener(event, activity, { passive: true });
document.addEventListener("visibilitychange", () => {
  if (deadline && Date.now() >= deadline) lock("Locked after 15 minutes of inactivity.");
  else if (worker) drive({ type: "visible", active: !document.hidden });
});
addEventListener("online", () => {
  if (paired.value) drive({ type: "refresh" });
});
addEventListener("pagehide", () => lock(""));
addEventListener("hashchange", () => {
  const invite = location.hash.slice(1);
  if (!invite) return;
  history.replaceState(null, "", location.pathname + location.search);
  lock("");
  fragment = invite;
  hasInvite.value = true;
});

listenServiceWorkerDeepLinks((target) => {
  pendingDeepLink.value = target;
  applyDeepLinkIfReady();
});

// Load saved host summaries only if the user is not entering a private-tab invite flow.
if (!fragment && typeof indexedDB !== "undefined") {
  void (async () => {
    if (
      indexedDB.databases &&
      !(await indexedDB.databases()).some((d) => d.name === "cobyte-remote")
    ) {
      hostsLoaded.value = true;
      return;
    }
    drive({ type: "hosts.list" });
  })();
} else {
  hostsLoaded.value = true;
}

function start(action: Action) {
  busy.value = true;
  error.value = "";
  if (action.type === "forget" || (action.type === "begin" && action.tier === 0)) {
    clearHostDrafts();
    clearStageStripMemory();
    clearAllStageStripStorage();
    void clearOfflineShell()
      .then(() => {
        drive(action);
        activity();
      })
      .catch(() => {
        busy.value = false;
        error.value = "Could not clear saved app data.";
      });
  } else {
    drive(action);
    activity();
  }
}

function send(command: Command, onAcceptedClearQuote?: () => void) {
  const hostId = activeHost.value?.hostId;
  if (!paired.value || switchingHost.value || !hostId) return;
  error.value = "";
  if (onAcceptedClearQuote) {
    pendingDraftClears.set(command.args.commandId, {
      hostId,
      threadId: command.args.threadId ?? "",
      clearQuote: onAcceptedClearQuote,
    });
  }
  if (!outbox.value.some((c) => c.args.commandId === command.args.commandId)) {
    outbox.value = [...outbox.value, { ...command, state: "queued", attempts: 0 }];
  }
  drive({ type: "write", hostId, command });
}

function openModule(moduleId: RemoteUiModuleId) {
  const hostId = activeHost.value?.hostId;
  if (busy.value || switchingHost.value || !hostId) return;
  openPanel.value = true;
  busy.value = true;
  error.value = "";
  drive({ type: "module", hostId, moduleId, open: true });
}

function disableModule(moduleId?: RemoteUiModuleId) {
  const hostId = activeHost.value?.hostId;
  drive({
    type: "module",
    ...(hostId ? { hostId } : {}),
    moduleId: moduleId ?? activeModule.value?.moduleId,
    open: false,
  });
}

function extractModuleData(
  current: Thread,
  currentOutbox: Command[],
  access: "read" | "chat",
): ModuleBridgeData {
  const diffs: string[] = [];
  const logs: string[] = [];
  const texts: string[] = [];
  const attachments: { id: string; name?: string; mimeType: string }[] = [];
  for (const m of current.messages) {
    if (m.text) texts.push(m.text);
    if (m.attachments?.length) {
      for (const att of m.attachments) attachments.push(att);
    }
    let foundCodeDiff = false;
    for (const block of m.blocks ?? []) {
      if (block.kind !== "code") continue;
      if (/^(?:diff --git |--- |@@ -\d+)/mu.test(block.text)) {
        diffs.push(block.text);
        foundCodeDiff = true;
      } else {
        logs.push(block.text);
      }
    }
    if (!foundCodeDiff && /^(?:diff --git |@@ -\d+)/mu.test(m.text ?? "")) {
      diffs.push(m.text);
    }
  }
  const pendingRequestIds = currentOutbox
    .map((c) => c.args.requestId)
    .filter((reqId): reqId is string => typeof reqId === "string");
  return { diffs, logs, texts, attachments, cards: current.cards, access, pendingRequestIds };
}

function Pair() {
  const [pasteLink, setPasteLink] = useState("");
  const savedHosts = hosts.value;
  return (
    <main class="pair">
      <div class="brand">
        <img src="./icon.svg" width="36" height="36" alt="" />
        <strong>CoByte</strong>
      </div>
      <div class="pair-content">
        <h1>{sas.value ? "Compare pairing codes" : "Connect to your host"}</h1>
        {sas.value ? (
          <>
            <p>
              Check that these six digits match{" "}
              {sasHostLabel.value
                ? `the code on ${sasHostLabel.value}`
                : "the desktop Control Center"}
              .
            </p>
            {sasKeyReplaced.value && (
              <p role="alert">
                This host is presenting a new signing key. Confirming replaces the previously saved
                key and clears cached modules for this host.
              </p>
            )}
            <output class="digits">{sas.value}</output>
            <button
              type="button"
              class="primary"
              disabled={busy.value}
              onClick={() => start({ type: "confirm", sas: sas.value })}
            >
              Codes match
            </button>
            <button type="button" onClick={() => lock("Pairing cancelled.")}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <p>
              {hasInvite.value
                ? "Choose how this browser stores keys and encrypted snapshots for this host."
                : "Open a pairing link from your desktop Control Center, or reconnect a saved host."}
            </p>
            {hasInvite.value ? (
              <>
                <label>
                  Device storage
                  <select
                    value={tier.value}
                    onChange={(e) => (tier.value = Number(e.currentTarget.value) as Tier)}
                  >
                    <option value="0">Private · this tab only (15m auto-lock, 0 bytes)</option>
                    <option value="1">Light · encrypted conversations</option>
                    <option value="2">Offline · conversations, media and modules</option>
                  </select>
                </label>
                <button
                  type="button"
                  class="primary"
                  disabled={busy.value}
                  onClick={() => {
                    start({ type: "begin", fragment, tier: tier.value });
                    fragment = "";
                    hasInvite.value = false;
                  }}
                >
                  Pair this device
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy.value}
                  class="primary"
                  onClick={() => start({ type: "resume" })}
                >
                  Reconnect saved device
                </button>
                <details class="paste-invite">
                  <summary>Paste pairing link</summary>
                  <div class="stack">
                    <input
                      aria-label="Pairing link"
                      placeholder="https://…/#code=…"
                      value={pasteLink}
                      onInput={(e) => setPasteLink(e.currentTarget.value)}
                    />
                    <label>
                      Device storage
                      <select
                        value={tier.value}
                        onChange={(e) => (tier.value = Number(e.currentTarget.value) as Tier)}
                      >
                        <option value="0">Private · this tab only (15m auto-lock, 0 bytes)</option>
                        <option value="1">Light · encrypted conversations</option>
                        <option value="2">Offline · conversations, media and modules</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      class="primary"
                      disabled={busy.value || !pasteLink.trim()}
                      onClick={() => {
                        const raw = pasteLink.trim();
                        setPasteLink("");
                        start({ type: "begin", fragment: raw, tier: tier.value });
                      }}
                    >
                      Pair pasted link
                    </button>
                  </div>
                </details>
                <button
                  type="button"
                  disabled={busy.value}
                  onClick={() => start({ type: "forget" })}
                >
                  Remove saved device
                </button>
                {savedHosts.length > 0 && (
                  <div class="host-cards" role="list" aria-label="Saved hosts">
                    {savedHosts.map((h) => (
                      <div class="host-card" role="listitem" key={h.hostId}>
                        <div class="host-card-meta">
                          <strong>{h.label}</strong>
                          <small>
                            {["Private", "Light", "Offline"][h.tier]} · {h.deviceId.slice(0, 8)}
                          </small>
                        </div>
                        <div class="row">
                          <button
                            type="button"
                            class="primary"
                            disabled={busy.value}
                            onClick={() => start({ type: "resume", hostId: h.hostId })}
                          >
                            Connect
                          </button>
                          <button
                            type="button"
                            disabled={busy.value}
                            onClick={() => start({ type: "host.forget", hostId: h.hostId })}
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
            {hasInvite.value && (
              <button type="button" disabled={busy.value} onClick={() => start({ type: "forget" })}>
                Remove saved device
              </button>
            )}
          </>
        )}
        {error.value && <p role="alert">{error.value}</p>}
      </div>
    </main>
  );
}

function RequestCard({ card, focused }: { card: Card; focused: boolean }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const cardRef = useRef<HTMLElement>(null);
  const highRisk = card.kind === "approval" && isHighRiskCard(card);
  const readOnly = hostAccess.value === "read";
  const disabled =
    switchingHost.value || readOnly || outbox.value.some((c) => c.args.requestId === card.id);

  useEffect(() => {
    if (focused) cardRef.current?.scrollIntoView({ block: "nearest" });
  }, [focused]);

  function answer(decision?: "allow" | "deny") {
    if (!selected.value || readOnly) return;
    if (decision === "allow" && highRisk) return;
    const args = { commandId: crypto.randomUUID(), threadId: selected.value, requestId: card.id };
    send(
      decision
        ? { op: "approval.respond", args: { ...args, decision } }
        : { op: "question.respond", args: { ...args, answers } },
    );
  }
  return (
    <section
      ref={cardRef}
      class={"request" + (focused ? " request-focused" : "") + (highRisk ? " request-high" : "")}
      data-request-id={card.id}
      data-focused-request={focused ? "true" : undefined}
    >
      <strong>{card.text}</strong>
      {highRisk && (
        <small class="status-warn">
          High-risk control-plane action (SEC-04): approve in Desktop Control Center or deny here.
        </small>
      )}
      {card.kind === "approval" ? (
        <div class="row">
          <button
            type="button"
            class="primary"
            disabled={disabled || highRisk}
            onClick={() => answer("allow")}
          >
            {highRisk ? "Desktop only" : "Allow once"}
          </button>
          <button type="button" disabled={disabled} onClick={() => answer("deny")}>
            Deny
          </button>
        </div>
      ) : (
        <>
          {card.questions?.map((q) => (
            <label key={q.id}>
              {q.text}
              {q.options.length ? (
                <select
                  aria-label={q.text}
                  value={answers[q.id] ?? ""}
                  onChange={(e) => setAnswers({ ...answers, [q.id]: e.currentTarget.value })}
                >
                  <option value="">Choose…</option>
                  {q.options.map((o) => (
                    <option key={o}>{o}</option>
                  ))}
                </select>
              ) : (
                <input
                  aria-label={q.text}
                  value={answers[q.id] ?? ""}
                  onInput={(e) => setAnswers({ ...answers, [q.id]: e.currentTarget.value })}
                />
              )}
            </label>
          ))}
          <button
            type="button"
            class="primary"
            disabled={disabled || !card.questions?.every((q) => answers[q.id]?.trim())}
            onClick={() => answer()}
          >
            Send answer
          </button>
        </>
      )}
    </section>
  );
}

const draftsByThread = new Map<string, string>();

function HostApprovalsBanner() {
  const [expandedDiffId, setExpandedDiffId] = useState<string | null>(null);
  const approvals = (shell.value.hostApprovals ?? []).filter((item) => item.status === "pending");
  if (approvals.length === 0) return null;
  const readOnly = hostAccess.value === "read";
  const hostLabel = activeHost.value?.label ?? "Host";

  function respond(requestId: string, decision: "approve" | "reject") {
    if (readOnly || switchingHost.value) return;
    send({
      op: "host.approval.respond",
      args: { commandId: crypto.randomUUID(), requestId, decision },
    });
  }

  return (
    <div class="host-approvals-banner" role="region" aria-label="Pending host approvals">
      <div class="host-approvals-head">
        <strong>
          {hostLabel} · {approvals.length} pending{" "}
          {approvals.length === 1 ? "approval" : "approvals"}
        </strong>
      </div>
      {approvals.map((item) => {
        const inFlight = outbox.value.some((c) => c.args.requestId === item.requestId);
        const expanded = expandedDiffId === item.requestId;
        return (
          <section
            class="host-approval-card"
            key={item.requestId}
            data-host-approval-id={item.requestId}
          >
            <div class="host-approval-title">
              <span class="runtime-pill runtime-pill-warn">{item.kind}</span>
              <strong>{item.summary}</strong>
            </div>
            <small class="host-approval-meta">
              {item.pluginId} · {item.reasons.join(", ")}
            </small>
            <button
              type="button"
              class="runtime-toggle-btn"
              onClick={() => setExpandedDiffId(expanded ? null : item.requestId)}
            >
              {expanded ? "Hide diff" : "View diff"}
            </button>
            {expanded && (
              <pre class="host-approval-diff">{JSON.stringify(item.diffPreview, null, 2)}</pre>
            )}
            {!readOnly ? (
              <div class="row">
                <button
                  type="button"
                  class="primary"
                  disabled={switchingHost.value || inFlight}
                  onClick={() => respond(item.requestId, "approve")}
                >
                  Approve &amp; Apply
                </button>
                <button
                  type="button"
                  disabled={switchingHost.value || inFlight}
                  onClick={() => respond(item.requestId, "reject")}
                >
                  Reject
                </button>
              </div>
            ) : (
              <small class="host-approval-meta">Read-only access: cannot resolve approval.</small>
            )}
          </section>
        );
      })}
    </div>
  );
}

const STAGE_LONG_PRESS_MS = 450;

function StageStripDroplet({
  item,
  disabled,
  onSelect,
  onTogglePin,
}: {
  item: RemoteStageStripItem;
  disabled: boolean;
  onSelect: (threadId: string) => void;
  onTogglePin: (threadId: string) => void;
}) {
  const timerRef = useRef<number | null>(null);
  const pressRef = useRef<{ x: number; y: number; triggered: boolean } | null>(null);

  const cancelLongPress = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => () => cancelLongPress(), []);

  return (
    <div
      class={
        "stage-droplet" + (item.selected ? " is-selected" : "") + (item.pinned ? " is-pinned" : "")
      }
      data-thread-id={item.id}
      data-beacon={item.beacon}
    >
      <button
        type="button"
        role="tab"
        aria-selected={item.selected}
        disabled={disabled}
        class="stage-droplet-trigger"
        onPointerDown={(e) => {
          if (disabled || e.button !== 0) return;
          pressRef.current = { x: e.clientX, y: e.clientY, triggered: false };
          cancelLongPress();
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            if (pressRef.current) pressRef.current.triggered = true;
            onTogglePin(item.id);
          }, STAGE_LONG_PRESS_MS);
        }}
        onPointerMove={(e) => {
          const origin = pressRef.current;
          if (!origin || timerRef.current === null) return;
          if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 8) {
            cancelLongPress();
          }
        }}
        onPointerUp={cancelLongPress}
        onPointerCancel={cancelLongPress}
        onPointerLeave={cancelLongPress}
        onClick={() => {
          if (pressRef.current?.triggered) {
            pressRef.current = null;
            return;
          }
          pressRef.current = null;
          if (!item.selected) onSelect(item.id);
        }}
      >
        <span class={"stage-dot stage-dot-" + item.beacon} aria-hidden="true" />
        <span class="stage-droplet-title">{item.title}</span>
      </button>
      {(item.selected || item.pinned) && (
        <button
          type="button"
          class={"stage-pin-btn" + (item.pinned ? " is-pinned" : "")}
          disabled={disabled}
          aria-pressed={item.pinned}
          aria-label={item.pinned ? `Unpin ${item.title}` : `Pin ${item.title}`}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin(item.id);
          }}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.65"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M9.5 2.5L13.5 6.5L10.5 9.5L10.5 11.5L4.5 5.5L6.5 5.5Z" />
            <path d="M7 9L2.5 13.5" />
          </svg>
        </button>
      )}
    </div>
  );
}

function StageStrip({ variant = "detail" }: { variant?: "detail" | "aside" }) {
  const activeId = selected.value;
  const items = deriveRemoteStageStripItems({
    threads: shell.value.threads,
    hostApprovals: shell.value.hostApprovals,
    pendingApprovalThreadIds: activeId && thread.value.cards.length > 0 ? [activeId] : undefined,
    selectedThreadId: activeId,
    persisted: stageStripState.value,
  });
  if (items.length === 0) return null;

  return (
    <div
      class={"stage-strip" + (variant === "aside" ? " stage-strip-aside" : "")}
      data-testid="remote-stage-strip"
      data-hscroll="true"
    >
      <div
        class="stage-strip-track"
        data-hscroll="true"
        role="tablist"
        aria-label="Active cockpit sessions"
      >
        {items.map((item) => (
          <StageStripDroplet
            key={item.id}
            item={item}
            disabled={switchingHost.value}
            onSelect={select}
            onTogglePin={toggleStagePin}
          />
        ))}
      </div>
    </div>
  );
}

function Conversation() {
  const id = selected.value;
  const [quote, setQuote] = useState<string>("");
  const [tiersOpen, setTiersOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  if (!id) {
    return (
      <>
        <StageStrip />
        <div class="empty">Select a conversation</div>
      </>
    );
  }
  const draft = composerDraft.value;
  const threadMeta = shell.value.threads.find((t) => t.id === id);
  const title = threadMeta?.title;
  const activeModel = thread.value.model ?? threadMeta?.model;
  const activeCoordinator = thread.value.coordinator ?? threadMeta?.coordinator;
  const readOnly = hostAccess.value === "read";
  const disablingCollab = outbox.value.some(
    (c) => c.op === "thread.coordinator.set" && c.args.threadId === id,
  );
  const rawMessages = thread.value.messages;
  const lastAssistantIdx = rawMessages.reduce(
    (acc, item, index) => (item.role !== "user" ? index : acc),
    -1,
  );
  const messages: Message[] = rawMessages.map((m, index) => ({
    ...m,
    delivered: m.role === "user",
    replied: m.role === "user" && index < lastAssistantIdx,
  }));

  const threadOutbox = outbox.value.filter((c) => c.args.threadId === id);
  const activeQueued = threadOutbox.filter((c) => !c.stopped);
  const stoppedQueued = threadOutbox.filter((c) => c.stopped);

  const pending: Message[] = threadOutbox
    .filter((c) => c.op === "message.send" && !rawMessages.some((m) => m.id === c.args.commandId))
    .map((c) => ({
      id: c.args.commandId,
      role: "user",
      text: c.args.text ?? "",
      pending: true,
      outboxState: c.state ?? (c.stopped ? "stopped" : "queued"),
      attempts: c.attempts ?? 0,
    }));

  function updateDraft(next: string) {
    const hostId = activeHost.value?.hostId;
    if (id && hostId) draftsByThread.set(draftKey(hostId, id), next);
    composerDraft.value = next;
  }

  function submit(e: Event) {
    e.preventDefault();
    const body = draft.trim();
    if (!body || !id || switchingHost.value) return;
    const text = quote ? `> ${quote}\n\n${body}` : body;
    // Keep the draft intact until the worker confirms local outbox persistence (`outbox.enqueued`).
    send({ op: "message.send", args: { threadId: id, commandId: crypto.randomUUID(), text } }, () =>
      setQuote(""),
    );
  }

  const focusTarget = focusedRequestId.value;
  const activeHostId = activeHost.value?.hostId;
  const driveScoped = (action: Action) => {
    if (action.type === "media" && activeHostId) {
      drive({ ...action, hostId: activeHostId, threadId: id });
      return;
    }
    drive(action);
  };

  return (
    <>
      <header>
        <button
          type="button"
          class="back"
          aria-label="Back to conversations"
          onClick={() => select(null)}
        >
          ←
        </button>
        <h2>{title}</h2>
        <span class={"conn-pill conn-" + status.value.toLowerCase().split(" ")[0]}>
          {status.value}
        </span>
        <button
          type="button"
          class="mobile-settings"
          onClick={() => (openPanel.value = true)}
          aria-label="Open device and plugins"
        >
          ☰
        </button>
      </header>
      <StageStrip />
      <HostApprovalsBanner />
      {(activeModel || activeCoordinator) && (
        <div class="runtime-strip" data-testid="remote-runtime-strip">
          <div class="runtime-strip-main">
            {activeModel && (
              <span class="runtime-pill">
                {activeModel.providerLabel} · {activeModel.model}
                {activeModel.reasoningEffort ? ` (${activeModel.reasoningEffort})` : ""}
              </span>
            )}
            {activeCoordinator && (
              <span
                class={
                  "runtime-pill " +
                  (activeCoordinator.enabled ? "runtime-pill-warn" : "runtime-pill-ok")
                }
              >
                {activeCoordinator.enabled
                  ? `Collab ON · ${activeCoordinator.strategy}`
                  : "Single model"}
              </span>
            )}
            {activeCoordinator?.tiers && activeCoordinator.tiers.length > 0 && (
              <button
                type="button"
                class="runtime-toggle-btn"
                onClick={() => setTiersOpen((prev) => !prev)}
              >
                {tiersOpen ? "Hide tiers" : "Tiers"}
              </button>
            )}
            {activeCoordinator?.enabled && !readOnly && (
              <button
                type="button"
                class="collab-stop-btn"
                disabled={switchingHost.value || disablingCollab}
                onClick={() =>
                  send({
                    op: "thread.coordinator.set",
                    args: { commandId: crypto.randomUUID(), threadId: id, enabled: false },
                  })
                }
              >
                Turn off Collab
              </button>
            )}
          </div>
          {tiersOpen && activeCoordinator?.tiers && (
            <div class="runtime-tiers">
              {activeCoordinator.tiers.map((item) => (
                <div class="runtime-tier-row" key={item.tier}>
                  <span class="runtime-tier-name">{item.tier.toUpperCase()}</span>
                  <span class="runtime-tier-val">
                    {item.providerLabel} · {item.model}
                  </span>
                </div>
              ))}
              {(activeCoordinator.planReview || activeCoordinator.deliveryReview) && (
                <small class="host-approval-meta">
                  AI Review · Plan: {activeCoordinator.planReview ?? "off"} · Delivery:{" "}
                  {activeCoordinator.deliveryReview ?? "off"}
                </small>
              )}
            </div>
          )}
        </div>
      )}
      <div class="timeline-stage">
        {thread.value.cards.length > 0 && (
          <div class="pinned">
            <span>
              Pinned · {thread.value.cards.length} pending{" "}
              {thread.value.cards.length === 1 ? "request" : "requests"}
            </span>
            <button
              type="button"
              class="pinned-action"
              onClick={() => openModule("ui.decision-deck")}
            >
              Decision Deck
            </button>
          </div>
        )}
        <Timeline
          messages={[...messages, ...pending]}
          drive={driveScoped}
          older={
            thread.value.historyCursor
              ? () => drive({ type: "history", ...(activeHostId ? { hostId: activeHostId } : {}) })
              : null
          }
          onQuote={(m) => {
            const snippet = m.text.replace(/\s+/gu, " ").trim().slice(0, 120);
            if (snippet) {
              setQuote(snippet);
              inputRef.current?.focus();
            }
          }}
          onInspectMedia={() => openModule("ui.media-viewer")}
          onInspectPdf={() => openModule("ui.doc-pdf")}
          onInspectOffice={() => openModule("ui.doc-office")}
        />
      </div>
      {activeQueued.length > 0 && (
        <div class="outbox-bar" role="status" aria-live="polite">
          <span>
            {status.value === "Offline (cached)"
              ? `Offline · ${activeQueued.length} queued · auto-sends on reconnect (0 duplicates)`
              : `${activeQueued.length} ${activeQueued.length === 1 ? "command" : "commands"} in outbox · idempotent retry active${
                  activeQueued.some((c) => (c.attempts ?? 0) > 1)
                    ? ` (attempt #${Math.max(...activeQueued.map((c) => c.attempts ?? 1))})`
                    : " (0 duplicates)"
                }`}
          </span>
          <button type="button" onClick={() => drive({ type: "refresh" })}>
            Retry now
          </button>
        </div>
      )}
      <div class="requests">
        {stoppedQueued.map((c) => (
          <section class="request" key={c.args.commandId}>
            <strong>Host did not accept this request.</strong>
            {c.lastError && <small>{c.lastError}</small>}
            <div class="row">
              <button
                type="button"
                disabled={switchingHost.value}
                onClick={() =>
                  drive({
                    type: "resolve-write",
                    id: c.args.commandId,
                    retry: true,
                    ...(activeHostId ? { hostId: activeHostId } : {}),
                  })
                }
              >
                Retry
              </button>
              <button
                type="button"
                disabled={switchingHost.value}
                onClick={() =>
                  drive({
                    type: "resolve-write",
                    id: c.args.commandId,
                    retry: false,
                    ...(activeHostId ? { hostId: activeHostId } : {}),
                  })
                }
              >
                Discard
              </button>
            </div>
          </section>
        ))}
        {thread.value.cards.map((card, index) => (
          <RequestCard
            key={card.id}
            card={card}
            focused={
              focusTarget === card.id || (focusTarget === "__first_approval__" && index === 0)
            }
          />
        ))}
      </div>
      {quote && (
        <div class="quote-bar">
          <span>Quoting: {quote}</span>
          <button type="button" aria-label="Clear quote" onClick={() => setQuote("")}>
            ×
          </button>
        </div>
      )}
      <div
        class="quick-rail"
        data-hscroll="true"
        role="toolbar"
        aria-label="One-handed quick modules"
      >
        {thread.value.cards.length > 0 && (
          <button
            type="button"
            class="quick-pill quick-pill-accent"
            disabled={switchingHost.value}
            onClick={() => openModule("ui.decision-deck")}
          >
            Decisions ({thread.value.cards.length})
          </button>
        )}
        <button
          type="button"
          class="quick-pill"
          disabled={switchingHost.value}
          onClick={() => openModule("ui.diff-viewer")}
        >
          Diff
        </button>
        <button
          type="button"
          class="quick-pill"
          disabled={switchingHost.value}
          onClick={() => openModule("ui.math-mermaid")}
        >
          Math
        </button>
        <button
          type="button"
          class="quick-pill"
          disabled={switchingHost.value}
          onClick={() => openModule("ui.doc-pdf")}
        >
          PDF
        </button>
        <button
          type="button"
          class="quick-pill"
          disabled={switchingHost.value}
          onClick={() => openModule("ui.doc-office")}
        >
          Office
        </button>
        <button
          type="button"
          class="quick-pill"
          disabled={switchingHost.value}
          onClick={() => openModule("ui.terminal-lite")}
        >
          Logs
        </button>
        <button
          type="button"
          class="quick-pill"
          disabled={switchingHost.value}
          onClick={() => openModule("ui.media-viewer")}
        >
          Media
        </button>
      </div>
      <form class="composer" onSubmit={submit}>
        <button
          type="button"
          class="slash-btn"
          aria-label="Quick commands"
          disabled={switchingHost.value}
          onClick={() => openModule("ui.quick-commands")}
        >
          /
        </button>
        <input
          ref={inputRef}
          aria-label="Message"
          value={draft}
          disabled={switchingHost.value}
          onInput={(e) => updateDraft(e.currentTarget.value)}
          placeholder="Message your host…"
          maxLength={16384}
        />
        <button type="submit" class="primary" disabled={switchingHost.value || !draft.trim()}>
          Send
        </button>
      </form>
    </>
  );
}

function DeviceSheet() {
  const [newInvite, setNewInvite] = useState("");
  const [newTier, setNewTier] = useState<Tier>(tier.value === 0 ? 1 : tier.value);
  const bridgeData = useMemo(
    () => extractModuleData(thread.value, outbox.value, hostAccess.value),
    [thread.value, outbox.value, hostAccess.value],
  );
  const loaded = activeModule.value;
  const currentHost = activeHost.value;

  const moduleList: RemoteModuleItem[] = modules.value.length
    ? modules.value
    : [
        {
          id: "ui.quick-commands",
          name: "Quick Commands Palette",
          description: "Searchable prompt templates and slash commands.",
          version: "0.1.0",
          entryPath: "quick-commands.mjs",
          sizeBytes: 0,
          sha256: "",
          cached: false,
        },
        {
          id: "ui.diff-viewer",
          name: "Code Diff Viewer",
          description: "Inspect unified diffs and hunks.",
          version: "0.1.0",
          entryPath: "diff-viewer.mjs",
          sizeBytes: 0,
          sha256: "",
          cached: false,
        },
        {
          id: "ui.media-viewer",
          name: "Encrypted Media Viewer",
          description: "360px WebP thumbnails and full-res AEAD chunks.",
          version: "0.1.0",
          entryPath: "media-viewer.mjs",
          sizeBytes: 0,
          sha256: "",
          cached: false,
        },
        {
          id: "ui.terminal-lite",
          name: "Read-Only Log Stream",
          description: "Bounded ring-buffer log viewer.",
          version: "0.1.0",
          entryPath: "terminal-lite.mjs",
          sizeBytes: 0,
          sha256: "",
          cached: false,
        },
        {
          id: "ui.doc-pdf",
          name: "PDF Document Viewer",
          description: "Offline PDF inspector with FlateDecode text layer and search.",
          version: "0.1.0",
          entryPath: "doc-pdf.mjs",
          sizeBytes: 0,
          sha256: "",
          cached: false,
        },
        {
          id: "ui.doc-office",
          name: "Office Document Viewer",
          description: "Offline DOCX, XLSX, PPTX, and CSV viewer in the sandbox.",
          version: "0.1.0",
          entryPath: "doc-office.mjs",
          sizeBytes: 0,
          sha256: "",
          cached: false,
        },
        {
          id: "ui.math-mermaid",
          name: "Math & Mermaid Renderer",
          description: "On-demand KaTeX/MathML formulas and Mermaid SVG diagrams.",
          version: "0.1.0",
          entryPath: "math-mermaid.mjs",
          sizeBytes: 0,
          sha256: "",
          cached: false,
        },
        {
          id: "ui.decision-deck",
          name: "Decision Card Stack",
          description: "One-handed approval & question deck with SEC-04 desktop gating.",
          version: "0.1.0",
          entryPath: "decision-deck.mjs",
          sizeBytes: 0,
          sha256: "",
          cached: false,
        },
      ];

  async function togglePush() {
    pushNote.value = "";
    const hostId = currentHost?.hostId;
    if (!hostId) return;
    if (tier.value === 0) {
      pushNote.value =
        "Push notifications require Light or Offline storage so private tabs stay 0-byte.";
      return;
    }
    if (!pushConfig.value.supported) {
      pushNote.value = "This host does not have a Web Push delivery adapter configured.";
      return;
    }
    if (pushConfig.value.subscribed) {
      const endpoint = await unsubscribeBrowserPush(hostId).catch(() => undefined);
      drive({ type: "push.unsubscribe", hostId, ...(endpoint ? { endpoint } : {}) });
      return;
    }
    try {
      const result = await subscribeBrowserPush(hostId, pushConfig.value.vapidPublicKey);
      pushPermission.value = result.permission;
      if (result.subscription) {
        pushNote.value = "Registering push subscription with host…";
        drive({ type: "push.subscribe", hostId, subscription: result.subscription });
      } else if (result.note) {
        pushNote.value = result.note;
      }
    } catch (err) {
      pushNote.value = err instanceof Error ? err.message : "Could not enable push notifications.";
    }
  }

  return (
    <div class="shade">
      <section class="sheet" role="dialog" aria-modal="true" aria-label="Device and plugins">
        <header>
          <h2>Device &amp; plugins</h2>
          <button
            type="button"
            onClick={() => {
              openPanel.value = false;
              addingHost.value = false;
            }}
          >
            Close
          </button>
        </header>

        <section class="sheet-section">
          <h3>Paired hosts ({hosts.value.length || 1})</h3>
          <p class="sheet-meta">
            Active: <strong>{currentHost?.label ?? "CoByte Host"}</strong> ·{" "}
            {["Private tab (0 bytes)", "Light storage", "Offline storage"][tier.value]}
          </p>
          {shell.value.hostDefaults && (
            <p class="sheet-meta">
              {shell.value.hostDefaults.defaultModel
                ? `Default model: ${shell.value.hostDefaults.defaultModel.providerLabel} · ${shell.value.hostDefaults.defaultModel.model}`
                : ""}
              {shell.value.hostDefaults.defaultCoordinatorTemplateName
                ? ` · Collab template: ${shell.value.hostDefaults.defaultCoordinatorTemplateName}`
                : ""}
            </p>
          )}
          {hosts.value.length > 1 && tier.value > 0 && (
            <label>
              Switch host
              <select
                aria-label="Switch host"
                value={currentHost?.hostId ?? ""}
                onChange={(e) => switchHost(e.currentTarget.value)}
              >
                {hosts.value.map((h) => (
                  <option key={h.hostId} value={h.hostId}>
                    {h.label} ({h.deviceId.slice(0, 6)})
                  </option>
                ))}
              </select>
            </label>
          )}
          <div class="row">
            <button type="button" onClick={() => (addingHost.value = !addingHost.value)}>
              {addingHost.value ? "Cancel add host" : "+ Add host"}
            </button>
            <button
              type="button"
              onClick={() => applyTheme(theme.value === "dark" ? "light" : "dark")}
            >
              Theme: {theme.value === "dark" ? "CoByte Night" : "Light"}
            </button>
            <button type="button" onClick={() => lock("Device locked.")}>
              Lock device
            </button>
          </div>
          {addingHost.value && (
            <div class="stack add-host-box">
              <input
                aria-label="New host pairing link"
                placeholder="Paste #code=… or full pairing URL"
                value={newInvite}
                onInput={(e) => setNewInvite(e.currentTarget.value)}
              />
              <label>
                Storage for new host
                <select
                  aria-label="New host storage"
                  value={newTier}
                  onChange={(e) => setNewTier(Number(e.currentTarget.value) as Tier)}
                >
                  <option value="1">Light · isolated encrypted cache</option>
                  <option value="2">Offline · conversations, media and modules</option>
                  <option value="0">Private · replaces saved hosts (0 bytes)</option>
                </select>
              </label>
              <button
                type="button"
                class="primary"
                disabled={busy.value || !newInvite.trim()}
                onClick={() => {
                  const raw = newInvite.trim();
                  setNewInvite("");
                  start({ type: "begin", fragment: raw, tier: newTier });
                }}
              >
                Pair new host
              </button>
            </div>
          )}
        </section>

        <section class="sheet-section">
          <h3>On-demand UI modules (Ed25519 + SHA-256)</h3>
          <p class="sheet-meta">
            Loaded dynamically only when enabled. Disabling immediately unmounts and purges Cache
            Storage.
          </p>
          <div class="module-list">
            {moduleList.map((mod) => {
              const isOpen = loaded?.moduleId === mod.id;
              return (
                <div class={"module-row" + (isOpen ? " active" : "")} key={mod.id}>
                  <div class="module-info">
                    <strong>{mod.name}</strong>
                    <small>
                      {mod.id}
                      {mod.sizeBytes > 0 ? ` · ${(mod.sizeBytes / 1024).toFixed(1)} KB` : ""}
                      {mod.cached ? " · Cached" : ""}
                    </small>
                    <small>{mod.description}</small>
                  </div>
                  {isOpen ? (
                    <button type="button" onClick={() => disableModule(mod.id)}>
                      Disable &amp; purge cache
                    </button>
                  ) : (
                    <div class="row">
                      <button
                        type="button"
                        class="primary"
                        disabled={busy.value}
                        onClick={() => openModule(mod.id)}
                      >
                        Enable
                      </button>
                      {mod.cached && (
                        <button type="button" onClick={() => disableModule(mod.id)}>
                          Purge cache
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {loaded && (
            <div class="module-stage">
              <div class="row">
                <span class="badge">
                  Verified Ed25519 + SHA-256 · {loaded.moduleId}
                  {loaded.fromCache ? " (Cache Storage)" : " (Host E2EE)"}
                </span>
                <button type="button" onClick={() => disableModule(loaded.moduleId)}>
                  Close module and clear cache
                </button>
              </div>
              <ModuleFrame
                loaded={loaded}
                theme={theme.value}
                data={bridgeData}
                onInsertPrompt={(text) => {
                  const prev = composerDraft.value;
                  const next = prev.trim() ? `${prev.trimEnd()}\n${text}` : text;
                  if (selected.value && currentHost?.hostId) {
                    draftsByThread.set(draftKey(currentHost.hostId, selected.value), next);
                  }
                  composerDraft.value = next;
                  openPanel.value = false;
                }}
                onFetchMedia={(attachmentId, original) =>
                  requestMediaBlob(attachmentId, original, drive, {
                    hostId: currentHost?.hostId,
                    threadId: selected.value ?? undefined,
                  })
                }
                onDecisionApprove={(requestId, decision) => {
                  const threadId = selected.value;
                  if (!threadId) return;
                  send({
                    op: "approval.respond",
                    args: { commandId: crypto.randomUUID(), threadId, requestId, decision },
                  });
                }}
                onDecisionAnswer={(requestId, answers) => {
                  const threadId = selected.value;
                  if (!threadId) return;
                  send({
                    op: "question.respond",
                    args: { commandId: crypto.randomUUID(), threadId, requestId, answers },
                  });
                }}
              />
            </div>
          )}
        </section>

        <section class="sheet-section">
          <h3>Web Push notifications</h3>
          <p class="sheet-meta">
            Permission: <strong>{pushPermission.value}</strong> · Host bridge:{" "}
            <strong>
              {!pushConfig.value.supported
                ? "Unavailable on host"
                : pushConfig.value.subscribed
                  ? `Subscribed (${pushConfig.value.privacyMode})`
                  : "Not subscribed"}
            </strong>
          </p>
          <div class="row">
            <button
              type="button"
              disabled={
                tier.value === 0 ||
                pushPermission.value === "unsupported" ||
                !pushConfig.value.supported
              }
              onClick={() => void togglePush()}
            >
              {pushConfig.value.subscribed ? "Disable notifications" : "Enable push notifications"}
            </button>
          </div>
          {pushNote.value && <p class="sheet-meta">{pushNote.value}</p>}
        </section>

        {shell.value.panel && (
          <section class="sheet-section">
            <Panel
              node={shell.value.panel}
              act={() => {
                error.value = "This host panel is read-only.";
              }}
            />
          </section>
        )}
      </section>
    </div>
  );
}

function Workspace() {
  const [edgeOffset, setEdgeOffset] = useState(0);
  const edgeStartRef = useRef<{ x: number; y: number } | null>(null);
  const threads = shell.value.threads.filter((t) => {
    if (project.value === "__active__") return t.running;
    return !project.value || t.projectId === project.value;
  });
  const currentHost = activeHost.value;

  return (
    <main class={"workspace " + (selected.value ? "detail" : "list")}>
      <nav>
        <div class="brand">
          <img src="./icon.svg" width="32" height="32" alt="" />
          <strong>CoByte</strong>
        </div>
        {hosts.value.length > 1 && tier.value > 0 ? (
          <label class="nav-host">
            Host
            <select
              aria-label="Active host"
              value={currentHost?.hostId ?? ""}
              onChange={(e) => switchHost(e.currentTarget.value)}
            >
              {hosts.value.map((h) => (
                <option key={h.hostId} value={h.hostId}>
                  {h.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p class="nav-host-pill">{currentHost?.label ?? "CoByte Host"} · E2EE</p>
        )}
        <h2>Projects</h2>
        <button type="button" aria-pressed={!project.value} onClick={() => (project.value = "")}>
          All conversations
        </button>
        <button
          type="button"
          aria-pressed={project.value === "__active__"}
          onClick={() => (project.value = "__active__")}
        >
          Active running
        </button>
        {shell.value.projects.map((p) => (
          <button
            type="button"
            aria-pressed={project.value === p.id}
            key={p.id}
            onClick={() => (project.value = p.id)}
          >
            {p.title}
          </button>
        ))}
        <div class="tools">
          <button type="button" onClick={() => (openPanel.value = true)}>
            Device &amp; plugins
          </button>
          <button type="button" onClick={() => lock("Device locked.")}>
            Lock
          </button>
        </div>
      </nav>
      <aside>
        <header>
          <div class="aside-title">
            <h2>Conversations</h2>
            <small>
              {currentHost?.label ?? "CoByte"} · {status.value}
            </small>
          </div>
          {hosts.value.length > 1 && tier.value > 0 && (
            <select
              class="mobile-host"
              aria-label="Mobile active host"
              value={currentHost?.hostId ?? ""}
              onChange={(e) => switchHost(e.currentTarget.value)}
            >
              {hosts.value.map((h) => (
                <option key={h.hostId} value={h.hostId}>
                  {h.label}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            class="mobile-settings"
            onClick={() => (openPanel.value = true)}
            aria-label="Device and plugins"
          >
            ☰
          </button>
        </header>
        <StageStrip variant="aside" />
        <div class="project-pills" role="tablist" aria-label="Project filter pills">
          <button
            type="button"
            role="tab"
            aria-selected={!project.value}
            onClick={() => (project.value = "")}
          >
            All
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={project.value === "__active__"}
            onClick={() => (project.value = "__active__")}
          >
            Active
          </button>
          {shell.value.projects.map((p) => (
            <button
              type="button"
              role="tab"
              key={p.id}
              aria-selected={project.value === p.id}
              onClick={() => (project.value = p.id)}
            >
              {p.title}
            </button>
          ))}
        </div>
        <select
          class="mobile-project"
          aria-label="Filter project"
          value={project.value}
          onChange={(e) => (project.value = e.currentTarget.value)}
        >
          <option value="">All projects</option>
          <option value="__active__">Active running</option>
          {shell.value.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>
        <HostApprovalsBanner />
        <div class="threads">
          {threads.map((t) => (
            <button
              type="button"
              key={t.id}
              aria-pressed={selected.value === t.id}
              onClick={() => select(t.id)}
            >
              <div class="thread-row-main">
                <span>{t.title}</span>
                {t.running && <small>Running</small>}
              </div>
              {(t.model || t.coordinator?.enabled) && (
                <div class="thread-meta">
                  {t.model && (
                    <span>
                      {t.model.providerLabel} · {t.model.model}
                    </span>
                  )}
                  {t.coordinator?.enabled && (
                    <span class="runtime-pill runtime-pill-warn">
                      Collab · {t.coordinator.strategy}
                    </span>
                  )}
                </div>
              )}
            </button>
          ))}
          {!threads.length && <p>No conversations in this project.</p>}
        </div>
      </aside>
      <section
        class="detail-pane"
        style={edgeOffset ? { transform: `translate3d(${edgeOffset}px, 0, 0)` } : undefined}
        onTouchStart={(e) => {
          if (!selected.value || e.touches.length !== 1 || isInsideHorizontalScroll(e.target)) {
            return;
          }
          const touch = e.touches[0]!;
          if (touch.clientX <= 28) {
            edgeStartRef.current = { x: touch.clientX, y: touch.clientY };
          }
        }}
        onTouchMove={(e) => {
          const origin = edgeStartRef.current;
          if (!origin || e.touches.length !== 1) return;
          const touch = e.touches[0]!;
          const dx = touch.clientX - origin.x;
          const dy = Math.abs(touch.clientY - origin.y);
          if (dy > 32 && dx < 24) {
            edgeStartRef.current = null;
            setEdgeOffset(0);
            return;
          }
          if (dx > 8) setEdgeOffset(Math.min(180, dx));
        }}
        onTouchEnd={() => {
          if (edgeOffset >= 72) select(null);
          edgeStartRef.current = null;
          setEdgeOffset(0);
        }}
        onTouchCancel={() => {
          edgeStartRef.current = null;
          setEdgeOffset(0);
        }}
      >
        <Conversation key={selected.value ?? ""} />
      </section>
      {openPanel.value && <DeviceSheet />}
      {error.value && (
        <div role="alert" class="toast">
          {error.value}
          <button type="button" onClick={() => (error.value = "")} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}
    </main>
  );
}

function App() {
  return paired.value ? <Workspace /> : <Pair />;
}

render(<App />, document.getElementById("app")!);
