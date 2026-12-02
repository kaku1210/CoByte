import type { JsonNode } from "@cobyte/plugin-ui-renderer/protocol";
import { isValidSandboxEnvelope } from "@cobyte/plugin-ui-renderer/sandboxBridge";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Card, LoadedModule } from "./model";

export interface ModuleBridgeData {
  readonly diffs: string[];
  readonly logs: string[];
  readonly texts: string[];
  readonly attachments: { id: string; name?: string; mimeType: string }[];
  readonly cards: Card[];
  readonly access: "read" | "chat";
  readonly pendingRequestIds: string[];
}

const PDF_EXT = /\.pdf$/iu;
const OFFICE_EXT = /\.(?:docx|xlsx|pptx|csv|tsv)$/iu;
const OFFICE_MIME =
  /^(?:application\/vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|text\/csv)$/iu;
const HIGH_RISK_CARD =
  /\b(?:egress-guard|firewall|unapproved\s+plugin|provider\s+secret|api[_ -]?key|storage_cleanup|database_reclaim|tunnel_action|terminal[_.: ]write|sudo\b|rm\s+-rf|format\s+disk|keyring|master\s+key)\b/iu;

function isPdfAttachment(att: { name?: string; mimeType: string }): boolean {
  return att.mimeType.toLowerCase() === "application/pdf" || PDF_EXT.test(att.name ?? "");
}

function isOfficeAttachment(att: { name?: string; mimeType: string }): boolean {
  return OFFICE_MIME.test(att.mimeType) || OFFICE_EXT.test(att.name ?? "");
}

export function isHighRiskCard(card: Card): boolean {
  return card.risk === "high" || card.desktopOnly === true || HIGH_RISK_CARD.test(card.text);
}

function projectModuleData(
  moduleId: LoadedModule["moduleId"],
  data: ModuleBridgeData,
): Partial<ModuleBridgeData> {
  switch (moduleId) {
    case "ui.diff-viewer":
      return { diffs: data.diffs };
    case "ui.quick-commands":
      return {};
    case "ui.media-viewer":
      return { attachments: data.attachments.filter((a) => a.mimeType.startsWith("image/")) };
    case "ui.terminal-lite":
      return { logs: data.logs };
    case "ui.doc-pdf":
      return { attachments: data.attachments.filter(isPdfAttachment) };
    case "ui.doc-office":
      return { attachments: data.attachments.filter(isOfficeAttachment) };
    case "ui.math-mermaid":
      return { texts: data.texts };
    case "ui.decision-deck":
      return {
        cards: data.cards,
        access: data.access,
        pendingRequestIds: data.pendingRequestIds,
      };
  }
}

export function Panel({
  node,
  act,
}: {
  node: JsonNode;
  act: (name: string, value?: string) => void;
}) {
  const { p } = node;
  const children = node.c?.map((c, index) => (
    <Panel key={c.k ?? `${node.t}:${c.t}:${index}`} node={c} act={act} />
  ));
  const label = p.labelI18n ?? p.i18n ?? p.titleI18n ?? "";
  const action = (value?: string) => {
    if (p.on) act(p.on.action, value);
  };
  switch (node.t) {
    case "Stack":
    case "Row":
      return <div class={node.t.toLowerCase()}>{children}</div>;
    case "Card":
      return (
        <section>
          <h3>{label}</h3>
          {p.kpi?.map((k) => (
            <p key={k.labelI18n}>
              {k.labelI18n} <strong>{k.value}</strong>
            </p>
          ))}
          {children}
        </section>
      );
    case "Text":
      return <p>{label}</p>;
    case "Badge":
      return <span class="badge">{label}</span>;
    case "Tabs":
      return (
        <div role="group" aria-label={label}>
          {p.options?.map((opt) => (
            <button type="button" key={opt.value} onClick={() => action(opt.value)}>
              {opt.labelI18n}
            </button>
          ))}
          {children}
        </div>
      );
    case "Button":
      return (
        <button type="button" disabled={!p.on} onClick={() => action()}>
          {label}
        </button>
      );
    case "Toggle":
      return (
        <label>
          <input
            type="checkbox"
            checked={p.value === true}
            disabled={!p.on}
            onChange={(e) => action(String(e.currentTarget.checked))}
          />
          {label}
        </label>
      );
    case "Select":
      return (
        <label>
          {label}
          <select value={String(p.value ?? "")} onChange={(e) => action(e.currentTarget.value)}>
            {p.options?.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.labelI18n}
              </option>
            ))}
          </select>
        </label>
      );
    case "Progress":
      return (
        <label>
          {label}
          <progress max="100" value={Number(p.value ?? 0)} />
        </label>
      );
    case "StreamLog":
    case "TerminalView":
      return <pre aria-label={label || node.t}>{String(p.value ?? "")}</pre>;
  }
}

export function ModuleFrame({
  loaded,
  theme,
  data,
  onInsertPrompt,
  onFetchMedia,
  onDecisionApprove,
  onDecisionAnswer,
}: {
  loaded: LoadedModule;
  theme: "light" | "dark";
  data: ModuleBridgeData;
  onInsertPrompt: (text: string) => void;
  onFetchMedia: (
    attachmentId: string,
    original: boolean,
  ) => Promise<{ blob: Blob | null; error?: string }>;
  onDecisionApprove?: (requestId: string, decision: "allow" | "deny") => void;
  onDecisionAnswer?: (requestId: string, answers: Record<string, string>) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const nonceRef = useRef("");
  const readyRef = useRef(false);
  const dataRef = useRef(data);
  const themeRef = useRef(theme);
  const insertRef = useRef(onInsertPrompt);
  const fetchMediaRef = useRef(onFetchMedia);
  const approveRef = useRef(onDecisionApprove);
  const answerRef = useRef(onDecisionAnswer);
  const [height, setHeight] = useState(320);

  useEffect(() => {
    dataRef.current = data;
    themeRef.current = theme;
    insertRef.current = onInsertPrompt;
    fetchMediaRef.current = onFetchMedia;
    approveRef.current = onDecisionApprove;
    answerRef.current = onDecisionAnswer;
  }, [data, theme, onInsertPrompt, onFetchMedia, onDecisionApprove, onDecisionAnswer]);

  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    const nonce = crypto.randomUUID();
    nonceRef.current = nonce;
    readyRef.current = false;

    const init = () =>
      frame.contentWindow?.postMessage({ type: "init", nonce, theme: themeRef.current }, "*");

    const handle = (e: MessageEvent) => {
      if (
        e.origin !== "null" ||
        e.source !== frame.contentWindow ||
        !isValidSandboxEnvelope(e.data, nonce)
      ) {
        return;
      }
      if (e.data.type === "ready") {
        readyRef.current = true;
        frame.contentWindow?.postMessage(
          {
            type: "mount",
            nonce,
            moduleId: loaded.moduleId,
            version: loaded.version,
            bytes: loaded.bytes,
            theme: themeRef.current,
            data: projectModuleData(loaded.moduleId, dataRef.current),
          },
          "*",
        );
        return;
      }
      if (e.data.type === "height.report") {
        const nextHeight = Number((e.data.payload as { height?: number } | undefined)?.height);
        if (Number.isFinite(nextHeight)) {
          setHeight(Math.max(180, Math.min(540, Math.ceil(nextHeight))));
        }
        return;
      }
      if (e.data.type === "rpc.invoke" && typeof e.data.requestId === "string") {
        const requestId = e.data.requestId;
        const call = e.data.payload as
          | { method?: string; params?: Record<string, unknown> }
          | undefined;
        const method = call?.method ?? "";
        const params = call?.params ?? {};

        const reply = (payload: unknown, transfer?: Transferable[]) => {
          if (nonceRef.current !== nonce) return;
          frame.contentWindow?.postMessage(
            { type: "rpc.result", nonce, requestId, payload },
            "*",
            transfer,
          );
        };

        if (method === "composer.insert" && typeof params.text === "string") {
          insertRef.current(params.text);
          reply({ ok: true });
          return;
        }
        if (method === "media.fetch" && typeof params.attachmentId === "string") {
          if (loaded.moduleId !== "ui.media-viewer") {
            reply({ ok: false, error: "Media access is not granted to this module." });
            return;
          }
          const exposed = dataRef.current.attachments.some((att) => att.id === params.attachmentId);
          if (!exposed) {
            reply({ ok: false, error: "Attachment is not in the active conversation." });
            return;
          }
          void fetchMediaRef
            .current(params.attachmentId, params.original === true)
            .then(async (res) => {
              if (!res.blob) {
                reply({ ok: false, error: res.error ?? "Image unavailable." });
                return;
              }
              const buffer = await res.blob.arrayBuffer();
              reply({ ok: true, buffer, mimeType: res.blob.type || "image/webp" }, [buffer]);
            })
            .catch(() => reply({ ok: false, error: "Image unavailable." }));
          return;
        }
        if (method === "document.fetch" && typeof params.attachmentId === "string") {
          const isPdfMod = loaded.moduleId === "ui.doc-pdf";
          const isOfficeMod = loaded.moduleId === "ui.doc-office";
          if (!isPdfMod && !isOfficeMod) {
            reply({ ok: false, error: "Document access is not granted to this module." });
            return;
          }
          const target = dataRef.current.attachments.find((att) => att.id === params.attachmentId);
          const allowed =
            target && (isPdfMod ? isPdfAttachment(target) : isOfficeAttachment(target));
          if (!allowed) {
            reply({ ok: false, error: "Document attachment is not in the active conversation." });
            return;
          }
          void fetchMediaRef
            .current(params.attachmentId, true)
            .then(async (res) => {
              if (!res.blob) {
                reply({ ok: false, error: res.error ?? "Document unavailable." });
                return;
              }
              const buffer = await res.blob.arrayBuffer();
              reply({ ok: true, buffer, mimeType: res.blob.type || target.mimeType }, [buffer]);
            })
            .catch(() => reply({ ok: false, error: "Document unavailable." }));
          return;
        }
        if (
          method === "decision.approve" &&
          typeof params.requestId === "string" &&
          (params.decision === "allow" || params.decision === "deny")
        ) {
          if (loaded.moduleId !== "ui.decision-deck") {
            reply({ ok: false, error: "Decision actions are restricted to Decision Deck." });
            return;
          }
          if (dataRef.current.access === "read") {
            reply({ ok: false, error: "Read-only remote grant cannot submit decisions." });
            return;
          }
          const card = dataRef.current.cards.find(
            (c) => c.id === params.requestId && c.kind === "approval",
          );
          if (!card) {
            reply({ ok: false, error: "Approval request is no longer pending." });
            return;
          }
          if (params.decision === "allow" && isHighRiskCard(card)) {
            reply({
              ok: false,
              error: "High-risk approvals require Desktop Control Center (SEC-04).",
            });
            return;
          }
          approveRef.current?.(params.requestId, params.decision);
          reply({ ok: true });
          return;
        }
        if (
          method === "decision.answer" &&
          typeof params.requestId === "string" &&
          params.answers &&
          typeof params.answers === "object" &&
          !Array.isArray(params.answers)
        ) {
          if (loaded.moduleId !== "ui.decision-deck") {
            reply({ ok: false, error: "Decision actions are restricted to Decision Deck." });
            return;
          }
          if (dataRef.current.access === "read") {
            reply({ ok: false, error: "Read-only remote grant cannot submit answers." });
            return;
          }
          const card = dataRef.current.cards.find(
            (c) => c.id === params.requestId && c.kind === "question",
          );
          if (!card) {
            reply({ ok: false, error: "Question request is no longer pending." });
            return;
          }
          const cleanAnswers: Record<string, string> = {};
          for (const [k, v] of Object.entries(params.answers as Record<string, unknown>)) {
            if (typeof v === "string") cleanAnswers[k] = v;
          }
          answerRef.current?.(params.requestId, cleanAnswers);
          reply({ ok: true });
          return;
        }
        reply({ ok: false, error: "Method not permitted in remote sandbox." });
      }
    };

    window.addEventListener("message", handle);
    frame.addEventListener("load", init);
    frame.src = "./module.html";
    return () => {
      readyRef.current = false;
      nonceRef.current = "";
      window.removeEventListener("message", handle);
      frame.removeEventListener("load", init);
    };
  }, [loaded]);

  useEffect(() => {
    const frame = ref.current;
    if (!frame || !readyRef.current || !nonceRef.current) return;
    frame.contentWindow?.postMessage(
      {
        type: "theme.sync",
        nonce: nonceRef.current,
        payload: { theme, data: projectModuleData(loaded.moduleId, data) },
      },
      "*",
    );
  }, [loaded.moduleId, theme, data]);

  return (
    <iframe
      ref={ref}
      class="module-frame"
      style={{ height: `${height}px` }}
      title={`Verified module ${loaded.moduleId}`}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
    />
  );
}
