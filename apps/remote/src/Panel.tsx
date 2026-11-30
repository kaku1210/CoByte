import type { JsonNode } from "@cobyte/plugin-ui-renderer/protocol";
import { isValidSandboxEnvelope } from "@cobyte/plugin-ui-renderer/sandboxBridge";
import { useEffect, useRef } from "preact/hooks";

export function Panel({
  node,
  act,
}: {
  node: JsonNode;
  act: (name: string, value?: string) => void;
}) {
  const { p } = node;
  const children = node.c?.map((c, index) => <Panel key={c.k ?? index} node={c} act={act} />);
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
            <button key={opt.value} onClick={() => action(opt.value)}>
              {opt.labelI18n}
            </button>
          ))}
          {children}
        </div>
      );
    case "Button":
      return (
        <button disabled={!p.on} onClick={() => action()}>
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
              <option value={opt.value}>{opt.labelI18n}</option>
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
export function ModuleFrame({ bytes }: { bytes: Uint8Array }) {
  const ref = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    const nonce = crypto.randomUUID();
    const init = () => frame.contentWindow?.postMessage({ type: "init", nonce }, "*");
    const handle = (e: MessageEvent) => {
      if (
        e.origin === "null" &&
        e.source === frame.contentWindow &&
        isValidSandboxEnvelope(e.data, nonce) &&
        e.data.type === "ready"
      ) {
        frame.contentWindow?.postMessage({ type: "mount", nonce, bytes }, "*");
      }
    };
    window.addEventListener("message", handle);
    frame.addEventListener("load", init);
    frame.src = "./module.html";
    return () => {
      window.removeEventListener("message", handle);
      frame.removeEventListener("load", init);
    };
  }, [bytes]);
  return (
    <iframe
      ref={ref}
      title="Quick command reference"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
    />
  );
}
