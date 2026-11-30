import { render } from "preact";
import { signal, batch } from "@preact/signals";
import { useState } from "preact/hooks";
import { Panel, ModuleFrame } from "./Panel";
import { Timeline } from "./Timeline";
import { receivedMedia } from "./AttachmentView";
import { clearOfflineShell, enableOfflineShell } from "./offline";
import {
  emptyThread,
  emptyShell,
  type Action,
  type Card,
  type Command,
  type Notice,
  type Thread,
  type Tier,
} from "./model";
import "./style.css";

let fragment = location.hash.slice(1);
if (location.hash) history.replaceState(null, "", location.pathname + location.search);
const hasInvite = signal(Boolean(fragment));
const paired = signal(false),
  busy = signal(false),
  sas = signal(""),
  error = signal("");
const tier = signal<Tier>(matchMedia("(max-width: 720px)").matches ? 1 : 0);
const shell = signal(emptyShell),
  selected = signal<string | null>(null),
  project = signal(""),
  status = signal("Idle");
const thread = signal<Thread>(emptyThread),
  outbox = signal<Command[]>([]),
  moduleBytes = signal<Uint8Array | null>(null);
const openPanel = signal(false);
let worker: Worker | undefined,
  expireTimer: number | undefined,
  nextFrame = 0,
  pendingThread: Thread | undefined,
  lastCommit = 0,
  deadline = 0;
function drive(action: Action) {
  if (!worker) {
    worker = new Worker(new URL("./remote.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<Notice>) => receive(e.data);
    worker.onerror = () => {
      busy.value = false;
      error.value = "The secure worker could not complete the request.";
    };
  }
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
function lock(reason: string) {
  worker?.terminate();
  worker = undefined;
  fragment = "";
  deadline = 0;
  clearTimeout(expireTimer);
  clearFrame();
  batch(() => {
    paired.value = false;
    busy.value = false;
    hasInvite.value = false;
    sas.value = "";
    shell.value = emptyShell;
    thread.value = emptyThread;
    outbox.value = [];
    moduleBytes.value = null;
    selected.value = null;
    project.value = "";
    openPanel.value = false;
    status.value = "Idle";
    error.value = reason;
  });
}
function select(id: string | null) {
  clearFrame();
  thread.value = emptyThread;
  selected.value = id;
  openPanel.value = false;
  drive({ type: "select", id });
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
      sas.value = msg.value;
      activity();
      break;
    case "paired":
      paired.value = true;
      busy.value = false;
      tier.value = msg.tier;
      sas.value = "";
      fragment = "";
      error.value = "";
      drive({ type: "visible", active: !document.hidden });
      activity();
      if (msg.tier > 0)
        void enableOfflineShell().catch(() => {
          error.value = "Offline app storage unavailable.";
        });
      break;
    case "shell":
      shell.value = msg.value;
      if (selected.value && !msg.value.threads.some((t) => t.id === selected.value)) select(null);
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
    case "status":
      status.value = msg.value;
      break;
    case "media":
      receivedMedia(msg);
      break;
    case "module":
      moduleBytes.value = msg.bytes;
      busy.value = false;
      break;
    case "locked":
      lock(msg.reason);
      break;
    case "error":
      busy.value = false;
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
function start(action: Action) {
  busy.value = true;
  error.value = "";
  if (action.type === "forget" || (action.type === "begin" && action.tier === 0)) {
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
function send(command: Command) {
  if (!paired.value) return;
  error.value = "";
  outbox.value = [...outbox.value, command];
  drive({ type: "write", command });
}
function Pair() {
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
            <p>Check that these six digits match the code in the desktop Control Center.</p>
            <output class="digits">{sas.value}</output>
            <button
              class="primary"
              disabled={busy.value}
              onClick={() => start({ type: "confirm", sas: sas.value })}
            >
              Codes match
            </button>
            <button onClick={() => lock("Pairing cancelled.")}>Cancel</button>
          </>
        ) : (
          <>
            <p>
              {hasInvite.value
                ? "Pairing replaces the saved device and its local conversations. Choose what this browser may keep."
                : "Open the pairing link from your desktop Control Center, or reconnect a saved device."}
            </p>
            {hasInvite.value && (
              <>
                <label>
                  Device storage
                  <select
                    value={tier.value}
                    onChange={(e) => (tier.value = Number(e.currentTarget.value) as Tier)}
                  >
                    <option value="0">Private · this tab only</option>
                    <option value="1">Light · conversations</option>
                    <option value="2">Offline · conversations and modules</option>
                  </select>
                </label>
                <button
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
            )}
            {!hasInvite.value && (
              <button
                disabled={busy.value}
                class="primary"
                onClick={() => start({ type: "resume" })}
              >
                Reconnect saved device
              </button>
            )}
            <button disabled={busy.value} onClick={() => start({ type: "forget" })}>
              Remove saved device
            </button>
          </>
        )}
        {error.value && <p role="alert">{error.value}</p>}
      </div>
    </main>
  );
}
function RequestCard({ card }: { card: Card }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const disabled = outbox.value.some((c) => c.args.requestId === card.id);
  function answer(decision?: "allow" | "deny") {
    if (!selected.value) return;
    const args = { commandId: crypto.randomUUID(), threadId: selected.value, requestId: card.id };
    send(
      decision
        ? { op: "approval.respond", args: { ...args, decision } }
        : { op: "question.respond", args: { ...args, answers } },
    );
  }
  return (
    <section class="request">
      <strong>{card.text}</strong>
      {card.kind === "approval" ? (
        <div>
          <button disabled={disabled} onClick={() => answer("allow")}>
            Allow once
          </button>
          <button disabled={disabled} onClick={() => answer("deny")}>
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
function Conversation() {
  const [draft, setDraft] = useState("");
  const id = selected.value;
  if (!id) return <div class="empty">Select a conversation</div>;
  const title = shell.value.threads.find((t) => t.id === id)?.title;
  const messages = thread.value.messages;
  const pending = outbox.value
    .filter(
      (c) =>
        c.op === "message.send" &&
        c.args.threadId === id &&
        !messages.some((m) => m.id === c.args.commandId),
    )
    .map((c) => ({ id: c.args.commandId, role: "user", text: c.args.text ?? "", pending: true }));
  function submit(e: Event) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || !id) return;
    send({ op: "message.send", args: { threadId: id, commandId: crypto.randomUUID(), text } });
    setDraft("");
  }
  return (
    <>
      <header>
        <button class="back" aria-label="Back to conversations" onClick={() => select(null)}>
          ←
        </button>
        <h2>{title}</h2>
        <span>{status.value}</span>
      </header>
      {thread.value.cards.length > 0 && (
        <div class="pinned">
          Pinned · {thread.value.cards.length} pending{" "}
          {thread.value.cards.length === 1 ? "request" : "requests"}
        </div>
      )}
      <Timeline
        messages={[...messages, ...pending]}
        drive={drive}
        older={thread.value.historyCursor ? () => drive({ type: "history" }) : null}
      />
      <div class="requests">
        {outbox.value
          .filter((c) => c.stopped && c.args.threadId === id)
          .map((c) => (
            <section class="request" key={c.args.commandId}>
              <strong>Host did not accept this request.</strong>
              <div>
                <button
                  onClick={() =>
                    drive({ type: "resolve-write", id: c.args.commandId, retry: true })
                  }
                >
                  Retry
                </button>
                <button
                  onClick={() =>
                    drive({ type: "resolve-write", id: c.args.commandId, retry: false })
                  }
                >
                  Discard
                </button>
              </div>
            </section>
          ))}
        {thread.value.cards.map((card) => (
          <RequestCard key={card.id} card={card} />
        ))}
      </div>
      <form class="composer" onSubmit={submit}>
        <input
          aria-label="Message"
          value={draft}
          onInput={(e) => setDraft(e.currentTarget.value)}
          placeholder="Message your host…"
          maxLength={16384}
        />
        <button class="primary" disabled={!draft.trim()}>
          Send
        </button>
      </form>
    </>
  );
}
function Workspace() {
  const threads = shell.value.threads.filter(
    (t) => !project.value || t.projectId === project.value,
  );
  return (
    <main class={"workspace " + (selected.value ? "detail" : "list")}>
      <nav>
        <div class="brand">
          <img src="./icon.svg" width="32" height="32" alt="" />
          <strong>CoByte</strong>
        </div>
        <h2>Projects</h2>
        <button aria-pressed={!project.value} onClick={() => (project.value = "")}>
          All conversations
        </button>
        {shell.value.projects.map((p) => (
          <button
            aria-pressed={project.value === p.id}
            key={p.id}
            onClick={() => (project.value = p.id)}
          >
            {p.title}
          </button>
        ))}
        <div class="tools">
          <button onClick={() => (openPanel.value = true)}>Device &amp; plugins</button>
          <button onClick={() => lock("Device locked.")}>Lock</button>
        </div>
      </nav>
      <aside>
        <header>
          <h2>Conversations</h2>
          <button
            class="mobile-settings"
            onClick={() => (openPanel.value = true)}
            aria-label="Device and plugins"
          >
            ☰
          </button>
        </header>
        <select
          class="mobile-project"
          aria-label="Filter project"
          value={project.value}
          onChange={(e) => (project.value = e.currentTarget.value)}
        >
          <option value="">All projects</option>
          {shell.value.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>
        <div class="threads">
          {threads.map((t) => (
            <button key={t.id} aria-pressed={selected.value === t.id} onClick={() => select(t.id)}>
              <span>{t.title}</span>
              {t.running && <small>Running</small>}
            </button>
          ))}
          {!threads.length && <p>No conversations in this project.</p>}
        </div>
      </aside>
      <section class="detail-pane">
        <Conversation key={selected.value ?? ""} />
      </section>
      {openPanel.value && (
        <div class="shade">
          <section class="sheet" role="dialog" aria-modal="true" aria-label="Device and plugins">
            <header>
              <h2>Device &amp; plugins</h2>
              <button
                onClick={() => {
                  openPanel.value = false;
                  drive({ type: "module", open: false });
                }}
              >
                Close
              </button>
            </header>
            <Panel
              node={{
                t: "Stack",
                p: {},
                c: [
                  {
                    t: "Text",
                    p: { i18n: ["Private tab", "Light storage", "Offline storage"][tier.value] },
                  },
                  { t: "Button", p: { labelI18n: "Lock device", on: { action: "lock" } } },
                  {
                    t: "Button",
                    p: {
                      labelI18n: moduleBytes.value
                        ? "Close module and clear cache"
                        : "Open quick command reference",
                      on: { action: "module" },
                    },
                  },
                ],
              }}
              act={(a) => {
                if (a === "lock") lock("Device locked.");
                if (a === "module" && !busy.value) {
                  busy.value = true;
                  drive({ type: "module", open: !moduleBytes.value });
                }
              }}
            />
            {shell.value.panel && (
              <Panel
                node={shell.value.panel}
                act={() => {
                  error.value = "This host panel is read-only.";
                }}
              />
            )}
            {moduleBytes.value && <ModuleFrame bytes={moduleBytes.value} />}
          </section>
        </div>
      )}
      {error.value && (
        <div role="alert" class="toast">
          {error.value}
          <button onClick={() => (error.value = "")} aria-label="Dismiss">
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
