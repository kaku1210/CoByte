// Zero-dependency on-demand KaTeX/LaTeX + Mermaid Renderer (ui.math-mermaid).
// Compiles LaTeX expressions to native MathML and Mermaid diagrams (flowchart, sequence, state, pie)
// to pure SVG DOM nodes inside the isolated sandbox iframe (connect-src 'none', style-src 'self').

export const MODULE_ID = "ui.math-mermaid";

const MATH_NS = "http://www.w3.org/1998/Math/MathML";
const SVG_NS = "http://www.w3.org/2000/svg";

const LATEX_SYMBOLS = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ϵ",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  rho: "ρ",
  sigma: "σ",
  tau: "τ",
  upsilon: "υ",
  phi: "ϕ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
  infty: "∞",
  partial: "∂",
  nabla: "∇",
  pm: "±",
  mp: "∓",
  times: "×",
  cdot: "·",
  div: "÷",
  neq: "≠",
  ne: "≠",
  le: "≤",
  leq: "≤",
  ge: "≥",
  geq: "≥",
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  propto: "∝",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  leftrightarrow: "↔",
  Rightarrow: "⇒",
  Leftarrow: "⇐",
  Leftrightarrow: "⇔",
  mapsto: "↦",
  in: "∈",
  notin: "∉",
  subset: "⊂",
  subseteq: "⊆",
  cup: "∪",
  cap: "∩",
  forall: "∀",
  exists: "∃",
  emptyset: "∅",
  dots: "…",
  ldots: "…",
  cdots: "⋯",
  sum: "∑",
  prod: "∏",
  int: "∫",
  oint: "∮",
  lim: "lim",
  sin: "sin",
  cos: "cos",
  tan: "tan",
  log: "log",
  ln: "ln",
  exp: "exp",
  max: "max",
  min: "min",
};

const BIG_OPS = new Set(["sum", "prod", "int", "oint", "lim"]);

/** Extract KaTeX/LaTeX equations and Mermaid diagrams from thread message texts or structured data. */
export function extractMathAndMermaid(data) {
  const items = [];
  const pushUnique = (kind, source, title) => {
    const clean = String(source ?? "").trim();
    if (!clean) return;
    if (items.some((it) => it.kind === kind && it.source === clean)) return;
    items.push({ kind, source: clean, title });
  };

  if (Array.isArray(data?.mathBlocks)) {
    for (const src of data.mathBlocks) pushUnique("math", src, "Formula");
  }
  if (Array.isArray(data?.mermaidBlocks)) {
    for (const src of data.mermaidBlocks) pushUnique("mermaid", src, "Diagram");
  }

  const texts = Array.isArray(data?.texts) ? data.texts.filter((t) => typeof t === "string") : [];
  for (const text of texts) {
    const fencedRegex = /```(mermaid|math|latex|katex)\s*\r?\n([\s\S]*?)```/giu;
    let m;
    while ((m = fencedRegex.exec(text)) !== null) {
      const lang = (m[1] ?? "").toLowerCase();
      pushUnique(
        lang === "mermaid" ? "mermaid" : "math",
        m[2],
        lang === "mermaid" ? "Mermaid" : "KaTeX",
      );
    }
    const stripped = text.replace(/```[\s\S]*?```/gu, "");
    const displayDollar = /\$\$([\s\S]+?)\$\$/gu;
    while ((m = displayDollar.exec(stripped)) !== null) {
      pushUnique("math", m[1], "Display math");
    }
    const displayBracket = /\\\[([\s\S]+?)\\\]/gu;
    while ((m = displayBracket.exec(stripped)) !== null) {
      pushUnique("math", m[1], "Display math");
    }
    const withoutDisplay = stripped
      .replace(/\$\$[\s\S]+?\$\$/gu, "")
      .replace(/\\\[[\s\S]+?\\\]/gu, "");
    const inlineDollar = /(?:^|[^\\$])\$([^\s$][^$\n]{1,160}?)\$/gu;
    while ((m = inlineDollar.exec(withoutDisplay)) !== null) {
      if (/[\\^_=+\-*/()]/u.test(m[1])) {
        pushUnique("math", m[1], "Inline math");
      }
    }
  }
  return items;
}

/** Parse LaTeX/KaTeX math into a lightweight AST suitable for native MathML rendering. */
export function parseLatexToAst(input) {
  const src = String(input ?? "").trim();
  let pos = 0;

  function skipWs() {
    while (pos < src.length && /\s/u.test(src[pos])) pos++;
  }

  function readGroup() {
    skipWs();
    if (src[pos] === "{") {
      pos++;
      const nodes = parseSeq("}");
      if (src[pos] === "}") pos++;
      return { type: "row", children: nodes };
    }
    return parseAtom();
  }

  function readBracketGroup() {
    skipWs();
    if (src[pos] !== "[") return null;
    pos++;
    const nodes = parseSeq("]");
    if (src[pos] === "]") pos++;
    return { type: "row", children: nodes };
  }

  function readCommandName() {
    let name = "";
    if (pos < src.length && !/[A-Za-z]/u.test(src[pos])) {
      return src[pos++];
    }
    while (pos < src.length && /[A-Za-z]/u.test(src[pos])) name += src[pos++];
    return name;
  }

  function parseMatrix(envName) {
    const endToken = `\\end{${envName}}`;
    const endIdx = src.indexOf(endToken, pos);
    const body = endIdx >= 0 ? src.slice(pos, endIdx) : src.slice(pos);
    pos = endIdx >= 0 ? endIdx + endToken.length : src.length;
    const rows = body
      .split(/\\\\/u)
      .map((r) => r.trim())
      .filter(Boolean)
      .map((rowStr) => rowStr.split("&").map((cell) => parseLatexToAst(cell)));
    return { type: "matrix", env: envName, rows };
  }

  function parseAtom() {
    skipWs();
    if (pos >= src.length) return null;
    const ch = src[pos];
    if (ch === "{") return readGroup();
    if (ch === "\\") {
      pos++;
      const cmd = readCommandName();
      if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
        const num = readGroup() ?? { type: "row", children: [] };
        const den = readGroup() ?? { type: "row", children: [] };
        return { type: "frac", num, den };
      }
      if (cmd === "sqrt") {
        const index = readBracketGroup();
        const body = readGroup() ?? { type: "row", children: [] };
        return index ? { type: "root", index, body } : { type: "sqrt", body };
      }
      if (cmd === "text" || cmd === "mathrm" || cmd === "operatorname") {
        skipWs();
        if (src[pos] === "{") {
          pos++;
          let text = "";
          let depth = 1;
          while (pos < src.length && depth > 0) {
            if (src[pos] === "{") depth++;
            else if (src[pos] === "}") {
              depth--;
              if (depth === 0) {
                pos++;
                break;
              }
            }
            text += src[pos++];
          }
          return { type: "text", value: text };
        }
        return { type: "text", value: "" };
      }
      if (cmd === "mathbf" || cmd === "mathbb" || cmd === "mathcal") {
        const body = readGroup() ?? { type: "row", children: [] };
        return { type: "styled", variant: cmd, body };
      }
      if (cmd === "left" || cmd === "right") {
        skipWs();
        const delim = src[pos] === "\\" ? (pos++, readCommandName()) : (src[pos++] ?? "");
        if (delim === ".") return { type: "row", children: [] };
        return { type: "op", value: LATEX_SYMBOLS[delim] ?? delim };
      }
      if (cmd === "begin") {
        const envNode = readGroup();
        const envName = envNode?.children?.map((c) => c.value ?? "").join("") || "matrix";
        return parseMatrix(envName);
      }
      if (cmd === "," || cmd === ";" || cmd === ":" || cmd === "quad" || cmd === "qquad") {
        return { type: "text", value: cmd.includes("quad") ? "  " : " " };
      }
      if (cmd === "{" || cmd === "}" || cmd === "%" || cmd === "$" || cmd === "_") {
        return { type: "op", value: cmd };
      }
      const mapped = LATEX_SYMBOLS[cmd];
      if (mapped) {
        return { type: BIG_OPS.has(cmd) ? "bigop" : "op", value: mapped };
      }
      return { type: "ident", value: cmd };
    }
    if (/[0-9]/u.test(ch)) {
      let num = "";
      while (pos < src.length && /[0-9.]/u.test(src[pos])) num += src[pos++];
      return { type: "num", value: num };
    }
    if (/[A-Za-z]/u.test(ch)) {
      pos++;
      return { type: "ident", value: ch };
    }
    pos++;
    return { type: "op", value: ch };
  }

  function parseSeq(stopChar) {
    const out = [];
    while (pos < src.length) {
      skipWs();
      if (pos >= src.length) break;
      if (stopChar && src[pos] === stopChar) break;
      let base = parseAtom();
      if (!base) break;
      let sub = null;
      let sup = null;
      while (pos < src.length) {
        skipWs();
        if (src[pos] === "_" && !sub) {
          pos++;
          sub = readGroup();
        } else if (src[pos] === "^" && !sup) {
          pos++;
          sup = readGroup();
        } else {
          break;
        }
      }
      if (sub || sup) {
        base = { type: "script", base, sub, sup };
      }
      out.push(base);
    }
    return out;
  }

  return { type: "row", children: parseSeq("") };
}

function buildMathMlNode(ast) {
  const m = (tag, text) => {
    const el = document.createElementNS(MATH_NS, tag);
    if (text !== undefined) el.textContent = text;
    return el;
  };
  if (!ast) return m("mrow");
  switch (ast.type) {
    case "row": {
      const row = m("mrow");
      for (const child of ast.children ?? []) row.append(buildMathMlNode(child));
      return row;
    }
    case "num":
      return m("mn", ast.value);
    case "ident":
      return m("mi", ast.value);
    case "op":
    case "bigop":
      return m("mo", ast.value);
    case "text":
      return m("mtext", ast.value);
    case "styled": {
      const node = buildMathMlNode(ast.body);
      node.setAttribute(
        "mathvariant",
        ast.variant === "mathbf" ? "bold" : ast.variant === "mathbb" ? "double-struck" : "script",
      );
      return node;
    }
    case "frac": {
      const frac = m("mfrac");
      frac.append(buildMathMlNode(ast.num), buildMathMlNode(ast.den));
      return frac;
    }
    case "sqrt": {
      const el = m("msqrt");
      el.append(buildMathMlNode(ast.body));
      return el;
    }
    case "root": {
      const el = m("mroot");
      el.append(buildMathMlNode(ast.body), buildMathMlNode(ast.index));
      return el;
    }
    case "script": {
      const isBig = ast.base?.type === "bigop";
      if (ast.sub && ast.sup) {
        const el = m(isBig ? "munderover" : "msubsup");
        el.append(buildMathMlNode(ast.base), buildMathMlNode(ast.sub), buildMathMlNode(ast.sup));
        return el;
      }
      if (ast.sub) {
        const el = m(isBig ? "munder" : "msub");
        el.append(buildMathMlNode(ast.base), buildMathMlNode(ast.sub));
        return el;
      }
      const el = m(isBig ? "mover" : "msup");
      el.append(buildMathMlNode(ast.base), buildMathMlNode(ast.sup));
      return el;
    }
    case "matrix": {
      const outer = m("mrow");
      const open = ast.env === "bmatrix" ? "[" : ast.env === "vmatrix" ? "|" : "(";
      const close = ast.env === "bmatrix" ? "]" : ast.env === "vmatrix" ? "|" : ")";
      if (ast.env !== "matrix") outer.append(m("mo", open));
      const table = m("mtable");
      for (const r of ast.rows ?? []) {
        const mtr = m("mtr");
        for (const cell of r) {
          const mtd = m("mtd");
          mtd.append(buildMathMlNode(cell));
          mtr.append(mtd);
        }
        table.append(mtr);
      }
      outer.append(table);
      if (ast.env !== "matrix") outer.append(m("mo", close));
      return outer;
    }
    default:
      return m("mrow");
  }
}

function parseNodeSpec(rawToken) {
  const token = rawToken.trim();
  const patterns = [
    [/^([A-Za-z0-9_:-]+)\(\[(.+?)\]\)$/u, "stadium"],
    [/^([A-Za-z0-9_:-]+)\(\((.+?)\)\)$/u, "circle"],
    [/^([A-Za-z0-9_:-]+)\[\((.+?)\)\]$/u, "db"],
    [/^([A-Za-z0-9_:-]+)\{(.+?)\}$/u, "diamond"],
    [/^([A-Za-z0-9_:-]+)\((.+?)\)$/u, "rounded"],
    [/^([A-Za-z0-9_:-]+)\[(.+?)\]$/u, "rect"],
  ];
  for (const [regex, shape] of patterns) {
    const m = regex.exec(token);
    if (m) {
      return {
        id: m[1],
        label: m[2].replace(/^["']|["']$/gu, "").replace(/<br\s*\/?>/giu, " "),
        shape,
      };
    }
  }
  const id = token.replace(/^["']|["']$/gu, "");
  return { id, label: id === "[*]" ? "●" : id, shape: id === "[*]" ? "circle" : "rect" };
}

/** Parse a Mermaid diagram (flowchart/graph, sequenceDiagram, stateDiagram, pie) into structured IR. */
export function parseMermaidDiagram(source) {
  const lines = String(source ?? "")
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("%%"));
  if (!lines.length) return { kind: "empty" };

  const header = lines[0];
  if (/^sequenceDiagram\b/iu.test(header)) {
    const participants = [];
    const byId = new Map();
    const ensure = (id, label) => {
      const cleanId = id.trim();
      if (!byId.has(cleanId)) {
        const p = { id: cleanId, label: label?.trim() || cleanId };
        byId.set(cleanId, p);
        participants.push(p);
      } else if (label) {
        byId.get(cleanId).label = label.trim();
      }
      return cleanId;
    };
    const messages = [];
    for (const line of lines.slice(1)) {
      const part = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/iu.exec(line);
      if (part) {
        ensure(part[1], part[2]);
        continue;
      }
      const msg = /^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->|-x)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u.exec(
        line,
      );
      if (msg) {
        const from = ensure(msg[1]);
        const to = ensure(msg[3]);
        messages.push({
          from,
          to,
          dashed: msg[2].startsWith("--"),
          label: msg[4].trim(),
        });
      }
    }
    return { kind: "sequence", participants, messages };
  }

  if (/^pie\b/iu.test(header)) {
    let title = header.replace(/^pie\b\s*(?:showData\b\s*)?(?:title\s+)?/iu, "").trim();
    const slices = [];
    for (const line of lines.slice(1)) {
      const t = /^title\s+(.+)$/iu.exec(line);
      if (t) {
        title = t[1].trim();
        continue;
      }
      const slice = /^"([^"]+)"\s*:\s*([0-9.]+)$/u.exec(line);
      if (slice) slices.push({ label: slice[1], value: Number(slice[2]) || 0 });
    }
    return { kind: "pie", title, slices };
  }

  const isState = /^stateDiagram(?:-v2)?\b/iu.test(header);
  const flowMatch = /^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/iu.exec(header);
  const direction = flowMatch ? flowMatch[1].toUpperCase() : "TD";

  const nodes = new Map();
  const edges = [];
  const upsertNode = (spec) => {
    const existing = nodes.get(spec.id);
    if (!existing) {
      nodes.set(spec.id, { ...spec });
    } else if (spec.label !== spec.id && existing.label === existing.id) {
      existing.label = spec.label;
      existing.shape = spec.shape;
    }
  };

  for (const line of lines.slice(1)) {
    if (/^(?:subgraph|end|classDef|class|style|linkStyle)\b/iu.test(line)) continue;
    const edgeMatch =
      /^(.+?)\s*(?:-->\|([^|]+)\||-\.->\|([^|]+)\||==>\|([^|]+)\||--\s+([^-]+?)\s+-->|-->|-\.->|==>|---)\s*(.+)$/u.exec(
        line,
      );
    if (edgeMatch) {
      const leftSpec = parseNodeSpec(edgeMatch[1]);
      let rightRaw = edgeMatch[6].trim();
      let label = (edgeMatch[2] || edgeMatch[3] || edgeMatch[4] || edgeMatch[5] || "").trim();
      if (isState && rightRaw.includes(":")) {
        const colonIdx = rightRaw.indexOf(":");
        label = rightRaw.slice(colonIdx + 1).trim();
        rightRaw = rightRaw.slice(0, colonIdx).trim();
      }
      const rightSpec = parseNodeSpec(rightRaw);
      upsertNode(leftSpec);
      upsertNode(rightSpec);
      edges.push({
        from: leftSpec.id,
        to: rightSpec.id,
        label,
        dashed: line.includes("-.->"),
      });
      continue;
    }
    if (isState) {
      const stateDef = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_:-]+)$/iu.exec(line);
      if (stateDef) {
        upsertNode({ id: stateDef[2], label: stateDef[1], shape: "rounded" });
        continue;
      }
    }
    const standalone = parseNodeSpec(line);
    if (standalone.id && standalone.id.length <= 48 && !standalone.id.includes(" ")) {
      upsertNode(standalone);
    }
  }

  return {
    kind: isState ? "state" : "flowchart",
    direction: direction === "TB" ? "TD" : direction,
    nodes: Array.from(nodes.values()),
    edges,
  };
}

function svgEl(tag, attrs = {}, text) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text !== undefined) el.textContent = text;
  return el;
}

function renderMermaidSvg(parsed) {
  if (parsed.kind === "sequence" && parsed.participants.length) {
    const colW = 132;
    const padX = 24;
    const topY = 18;
    const boxH = 32;
    const rowH = 44;
    const width = Math.max(320, padX * 2 + parsed.participants.length * colW);
    const height = topY + boxH + 24 + Math.max(1, parsed.messages.length) * rowH + 28;
    const svg = svgEl("svg", {
      class: "mm-svg",
      viewBox: `0 0 ${width} ${height}`,
      width,
      height,
      role: "img",
      "aria-label": "Mermaid sequence diagram",
    });
    const defs = svgEl("defs");
    const marker = svgEl("marker", {
      id: "mm-arrow",
      viewBox: "0 0 10 10",
      refX: 8,
      refY: 5,
      markerWidth: 6,
      markerHeight: 6,
      orient: "auto-start-reverse",
    });
    marker.append(svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", class: "mm-arrow-head" }));
    defs.append(marker);
    svg.append(defs);

    const xById = new Map();
    parsed.participants.forEach((p, idx) => {
      const cx = padX + idx * colW + colW / 2;
      xById.set(p.id, cx);
      svg.append(
        svgEl("line", {
          x1: cx,
          y1: topY + boxH,
          x2: cx,
          y2: height - 16,
          class: "mm-lifeline",
        }),
      );
      svg.append(
        svgEl("rect", {
          x: cx - 54,
          y: topY,
          width: 108,
          height: boxH,
          rx: 6,
          class: "mm-node-box",
        }),
      );
      svg.append(
        svgEl(
          "text",
          { x: cx, y: topY + 20, "text-anchor": "middle", class: "mm-node-label" },
          p.label.slice(0, 16),
        ),
      );
    });

    parsed.messages.forEach((msg, idx) => {
      const y = topY + boxH + 28 + idx * rowH;
      const x1 = xById.get(msg.from) ?? padX;
      const x2 = xById.get(msg.to) ?? padX + colW;
      if (x1 === x2) {
        svg.append(
          svgEl("path", {
            d: `M ${x1} ${y - 6} H ${x1 + 36} V ${y + 10} H ${x1 + 4}`,
            class: "mm-edge" + (msg.dashed ? " mm-edge-dashed" : ""),
            "marker-end": "url(#mm-arrow)",
          }),
        );
        svg.append(
          svgEl("text", { x: x1 + 40, y: y + 4, class: "mm-edge-label" }, msg.label.slice(0, 28)),
        );
      } else {
        svg.append(
          svgEl("line", {
            x1,
            y1: y,
            x2: x2 + (x2 > x1 ? -4 : 4),
            y2: y,
            class: "mm-edge" + (msg.dashed ? " mm-edge-dashed" : ""),
            "marker-end": "url(#mm-arrow)",
          }),
        );
        svg.append(
          svgEl(
            "text",
            { x: (x1 + x2) / 2, y: y - 7, "text-anchor": "middle", class: "mm-edge-label" },
            msg.label.slice(0, 32),
          ),
        );
      }
    });
    return svg;
  }

  if (parsed.kind === "pie" && parsed.slices.length) {
    const total = parsed.slices.reduce((sum, s) => sum + Math.max(0, s.value), 0) || 1;
    const width = 360;
    const height = Math.max(190, 60 + parsed.slices.length * 22);
    const svg = svgEl("svg", {
      class: "mm-svg",
      viewBox: `0 0 ${width} ${height}`,
      width,
      height,
      role: "img",
      "aria-label": parsed.title || "Mermaid pie chart",
    });
    if (parsed.title) {
      svg.append(
        svgEl("text", { x: 16, y: 20, class: "mm-node-label" }, parsed.title.slice(0, 42)),
      );
    }
    const cx = 86;
    const cy = 108;
    const r = 64;
    let angle = -Math.PI / 2;
    parsed.slices.forEach((slice, idx) => {
      const frac = Math.max(0, slice.value) / total;
      const nextAngle = angle + frac * Math.PI * 2;
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(nextAngle);
      const y2 = cy + r * Math.sin(nextAngle);
      const large = frac > 0.5 ? 1 : 0;
      svg.append(
        svgEl("path", {
          d: `M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`,
          class: `mm-pie-${idx % 5}`,
        }),
      );
      const ly = 56 + idx * 22;
      svg.append(
        svgEl("rect", {
          x: 174,
          y: ly - 10,
          width: 12,
          height: 12,
          rx: 2,
          class: `mm-pie-${idx % 5}`,
        }),
      );
      svg.append(
        svgEl(
          "text",
          { x: 192, y: ly, class: "mm-edge-label" },
          `${slice.label} (${Math.round(frac * 100)}%)`,
        ),
      );
      angle = nextAngle;
    });
    return svg;
  }

  // Flowchart & state diagram layered layout
  const nodes = parsed.nodes ?? [];
  const edges = parsed.edges ?? [];
  if (!nodes.length) return null;

  const inDegree = new Map(nodes.map((n) => [n.id, 0]));
  const adj = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    if (adj.has(e.from) && inDegree.has(e.to)) {
      adj.get(e.from).push(e.to);
      inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
    }
  }

  const layerById = new Map();
  const queue = [];
  for (const n of nodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      layerById.set(n.id, 0);
      queue.push(n.id);
    }
  }
  if (!queue.length) {
    layerById.set(nodes[0].id, 0);
    queue.push(nodes[0].id);
  }
  while (queue.length) {
    const id = queue.shift();
    const curLayer = layerById.get(id) ?? 0;
    for (const next of adj.get(id) ?? []) {
      const nextLayer = curLayer + 1;
      if (!layerById.has(next)) {
        layerById.set(next, nextLayer);
        queue.push(next);
      }
    }
  }
  for (const n of nodes) {
    if (!layerById.has(n.id)) layerById.set(n.id, 0);
  }

  const layers = [];
  for (const n of nodes) {
    const l = layerById.get(n.id) ?? 0;
    if (!layers[l]) layers[l] = [];
    layers[l].push(n);
  }

  const horizontal = parsed.direction === "LR" || parsed.direction === "RL";
  const nodeW = 128;
  const nodeH = 40;
  const gapX = 34;
  const gapY = 44;
  const pad = 20;
  const maxPerLayer = Math.max(1, ...layers.map((l) => l?.length ?? 0));
  const width = horizontal
    ? pad * 2 + layers.length * nodeW + Math.max(0, layers.length - 1) * gapX
    : Math.max(320, pad * 2 + maxPerLayer * nodeW + Math.max(0, maxPerLayer - 1) * gapX);
  const height = horizontal
    ? Math.max(180, pad * 2 + maxPerLayer * nodeH + Math.max(0, maxPerLayer - 1) * gapY)
    : pad * 2 + layers.length * nodeH + Math.max(0, layers.length - 1) * gapY;

  const svg = svgEl("svg", {
    class: "mm-svg",
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    role: "img",
    "aria-label": `Mermaid ${parsed.kind} diagram`,
  });
  const defs = svgEl("defs");
  const marker = svgEl("marker", {
    id: "mm-flow-arrow",
    viewBox: "0 0 10 10",
    refX: 8,
    refY: 5,
    markerWidth: 6,
    markerHeight: 6,
    orient: "auto",
  });
  marker.append(svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", class: "mm-arrow-head" }));
  defs.append(marker);
  svg.append(defs);

  const posMap = new Map();
  layers.forEach((group, lIdx) => {
    if (!group) return;
    const count = group.length;
    group.forEach((node, i) => {
      let x;
      let y;
      if (horizontal) {
        const totalH = count * nodeH + (count - 1) * gapY;
        const startY = (height - totalH) / 2;
        x = pad + lIdx * (nodeW + gapX);
        y = startY + i * (nodeH + gapY);
      } else {
        const totalW = count * nodeW + (count - 1) * gapX;
        const startX = (width - totalW) / 2;
        x = startX + i * (nodeW + gapX);
        y = pad + lIdx * (nodeH + gapY);
      }
      posMap.set(node.id, { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2 });
    });
  });

  for (const edge of edges) {
    const a = posMap.get(edge.from);
    const b = posMap.get(edge.to);
    if (!a || !b) continue;
    const x1 = horizontal ? a.x + nodeW : a.cx;
    const y1 = horizontal ? a.cy : a.y + nodeH;
    const x2 = horizontal ? b.x - 3 : b.cx;
    const y2 = horizontal ? b.cy : b.y - 3;
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    const d = horizontal
      ? `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
    svg.append(
      svgEl("path", {
        d,
        class: "mm-edge" + (edge.dashed ? " mm-edge-dashed" : ""),
        "marker-end": "url(#mm-flow-arrow)",
      }),
    );
    if (edge.label) {
      svg.append(
        svgEl(
          "text",
          { x: midX, y: midY - 4, "text-anchor": "middle", class: "mm-edge-label" },
          edge.label.slice(0, 22),
        ),
      );
    }
  }

  for (const node of nodes) {
    const p = posMap.get(node.id);
    if (!p) continue;
    if (node.shape === "diamond") {
      const pts = `${p.cx},${p.y - 2} ${p.x + nodeW},${p.cy} ${p.cx},${p.y + nodeH + 2} ${p.x},${p.cy}`;
      svg.append(svgEl("polygon", { points: pts, class: "mm-node-box mm-node-diamond" }));
    } else if (node.shape === "circle") {
      svg.append(svgEl("circle", { cx: p.cx, cy: p.cy, r: 18, class: "mm-node-box" }));
    } else {
      svg.append(
        svgEl("rect", {
          x: p.x,
          y: p.y,
          width: nodeW,
          height: nodeH,
          rx: node.shape === "stadium" ? 20 : node.shape === "rounded" ? 10 : 5,
          class: "mm-node-box",
        }),
      );
    }
    svg.append(
      svgEl(
        "text",
        { x: p.cx, y: p.cy + 4, "text-anchor": "middle", class: "mm-node-label" },
        node.label.slice(0, 20),
      ),
    );
  }

  return svg;
}

export function mount(container, context) {
  const root = document.createElement("section");
  root.className = "mod-root mm-root";

  const toolbar = document.createElement("div");
  toolbar.className = "mod-toolbar";

  const filterSelect = document.createElement("select");
  filterSelect.className = "mod-select";
  filterSelect.setAttribute("aria-label", "Filter math or mermaid");
  for (const [val, label] of [
    ["all", "All"],
    ["math", "KaTeX / Math"],
    ["mermaid", "Mermaid"],
  ]) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    filterSelect.append(opt);
  }

  const sourceBtn = document.createElement("button");
  sourceBtn.type = "button";
  sourceBtn.className = "mod-btn";
  sourceBtn.textContent = "Source: Off";

  const scratchBtn = document.createElement("button");
  scratchBtn.type = "button";
  scratchBtn.className = "mod-btn";
  scratchBtn.textContent = "Scratchpad";

  toolbar.append(filterSelect, sourceBtn, scratchBtn);

  const metaEl = document.createElement("div");
  metaEl.className = "mod-meta";

  const scratchBox = document.createElement("div");
  scratchBox.className = "mm-scratch";
  const scratchArea = document.createElement("textarea");
  scratchArea.className = "mod-textarea";
  scratchArea.rows = 4;
  scratchArea.placeholder =
    "Paste LaTeX (e.g. \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}) or Mermaid (e.g. flowchart LR\\nA[Phone] --> B[Host])";
  scratchArea.setAttribute("aria-label", "Math or Mermaid scratchpad");
  scratchBox.append(scratchArea);

  const listEl = document.createElement("div");
  listEl.className = "mm-list";

  root.append(toolbar, metaEl, listEl);
  container.append(root);

  let extracted = extractMathAndMermaid(context?.initialData);
  let filterKind = "all";
  let showSource = false;
  let showScratch = false;
  let scratchText = "";

  function allItems() {
    const items = [...extracted];
    const manual = scratchText.trim();
    if (manual) {
      const isMermaid = /^(?:flowchart|graph|sequenceDiagram|stateDiagram|pie)\b/iu.test(manual);
      items.unshift({
        kind: isMermaid ? "mermaid" : "math",
        source: manual,
        title: isMermaid ? "Scratchpad Mermaid" : "Scratchpad KaTeX",
      });
    }
    return filterKind === "all" ? items : items.filter((item) => item.kind === filterKind);
  }

  function render() {
    if (showScratch && !scratchBox.isConnected) {
      metaEl.after(scratchBox);
    } else if (!showScratch && scratchBox.isConnected) {
      scratchBox.remove();
    }

    const items = allItems();
    listEl.replaceChildren();
    const mathCount = extracted.filter((i) => i.kind === "math").length;
    const mermaidCount = extracted.filter((i) => i.kind === "mermaid").length;
    metaEl.textContent = `Offline KaTeX/MathML + Mermaid SVG · ${mathCount} formula(s), ${mermaidCount} diagram(s)`;

    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "mod-meta";
      empty.textContent =
        "No LaTeX formulas ($$...$$) or ```mermaid blocks detected in this thread yet. Open Scratchpad to preview one.";
      listEl.append(empty);
      context?.reportHeight?.();
      return;
    }

    for (const item of items) {
      const card = document.createElement("article");
      card.className = "mm-card";

      const head = document.createElement("div");
      head.className = "mm-card-head";
      const badge = document.createElement("span");
      badge.className = "mod-tag";
      badge.textContent = item.kind === "mermaid" ? "Mermaid SVG" : "KaTeX / MathML";
      const quoteBtn = document.createElement("button");
      quoteBtn.type = "button";
      quoteBtn.className = "mod-btn";
      quoteBtn.textContent = "Quote";
      quoteBtn.addEventListener("click", () => {
        const fence =
          item.kind === "mermaid"
            ? `\`\`\`mermaid\n${item.source}\n\`\`\``
            : `$$\n${item.source}\n$$`;
        void context?.invokeRpc?.("composer.insert", { text: fence, focus: true });
      });
      head.append(badge, quoteBtn);
      card.append(head);

      const canvas = document.createElement("div");
      canvas.className = "mm-canvas";
      if (item.kind === "math") {
        const mathEl = document.createElementNS(MATH_NS, "math");
        mathEl.setAttribute("display", "block");
        mathEl.className = "mm-math";
        mathEl.append(buildMathMlNode(parseLatexToAst(item.source)));
        canvas.append(mathEl);
      } else {
        const parsed = parseMermaidDiagram(item.source);
        const svg = renderMermaidSvg(parsed);
        if (svg) {
          canvas.append(svg);
        } else {
          const fallback = document.createElement("p");
          fallback.className = "mod-meta";
          fallback.textContent = "Unable to parse Mermaid diagram syntax.";
          canvas.append(fallback);
        }
      }
      card.append(canvas);

      if (showSource) {
        const pre = document.createElement("pre");
        pre.className = "mm-source";
        pre.textContent = item.source;
        card.append(pre);
      }

      listEl.append(card);
    }

    context?.reportHeight?.();
  }

  filterSelect.addEventListener("change", () => {
    filterKind = filterSelect.value;
    render();
  });

  sourceBtn.addEventListener("click", () => {
    showSource = !showSource;
    sourceBtn.textContent = showSource ? "Source: On" : "Source: Off";
    render();
  });

  scratchBtn.addEventListener("click", () => {
    showScratch = !showScratch;
    scratchBtn.textContent = showScratch ? "Hide Scratchpad" : "Scratchpad";
    render();
  });

  scratchArea.addEventListener("input", () => {
    scratchText = scratchArea.value;
    render();
  });

  const unsubscribe = context?.onUpdate?.((update) => {
    if (update?.data) {
      extracted = extractMathAndMermaid(update.data);
      render();
    }
  });

  render();
  return () => {
    unsubscribe?.();
    root.remove();
  };
}
