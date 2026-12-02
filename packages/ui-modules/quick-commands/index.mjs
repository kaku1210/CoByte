// Zero-dependency on-demand Quick Commands Palette (ui.quick-commands).
// Runs inside the opaque sandbox frame or desktop host without inline styles or innerHTML.

export const MODULE_ID = "ui.quick-commands";

export const DEFAULT_COMMANDS = [
  {
    id: "review-changes",
    category: "Review",
    title: "Review changes",
    prompt: "Summarize the changes in this thread and list the files that need review.",
    vars: [],
  },
  {
    id: "check-tests",
    category: "Tests",
    title: "Check test results",
    prompt: "Which checks passed, which failed, and what still needs verification?",
    vars: [],
  },
  {
    id: "prepare-handoff",
    category: "Handoff",
    title: "Prepare a handoff",
    prompt: "Summarize the decisions, pending work and next step for this thread.",
    vars: [],
  },
  {
    id: "run-targeted-checks",
    category: "Tests",
    title: "Run targeted checks",
    prompt: "Run targeted typecheck and unit tests for {{scope}} and report exact results.",
    vars: [{ name: "scope", placeholder: "affected package or file" }],
  },
  {
    id: "explain-diff",
    category: "Review",
    title: "Explain risk & diff",
    prompt: "Inspect the diff on {{branch}} and flag any security, perf, or regression risks.",
    vars: [{ name: "branch", placeholder: "current branch" }],
  },
  {
    id: "slash-compact",
    category: "Slash",
    title: "/compact",
    prompt: "/compact",
    vars: [],
  },
  {
    id: "git-status-diff",
    category: "Git",
    title: "Inspect git status",
    prompt: "Check git status and summarize uncommitted changes without committing.",
    vars: [],
  },
];

/** Substitute {{var}} placeholders with user values cleanly. */
export function renderCommandTemplate(template, values = {}) {
  return String(template).replace(/\{\{(\w+)\}\}/gu, (_, name) => {
    const val = typeof values[name] === "string" ? values[name].trim() : "";
    return val || `<${name}>`;
  });
}

export function filterCommands(commands, query = "", category = "All") {
  const q = query.trim().toLowerCase();
  return commands.filter((cmd) => {
    if (category !== "All" && cmd.category !== category) return false;
    if (!q) return true;
    return (
      cmd.title.toLowerCase().includes(q) ||
      cmd.prompt.toLowerCase().includes(q) ||
      cmd.category.toLowerCase().includes(q)
    );
  });
}

export function mount(container, context) {
  const root = document.createElement("section");
  root.className = "mod-root qc-root";

  const intro = document.createElement("p");
  intro.className = "mod-intro";
  intro.textContent = "Select a thread to review its latest messages and insert quick prompts.";

  const search = document.createElement("input");
  search.type = "search";
  search.className = "mod-input";
  search.placeholder = "Search commands or templates…";
  search.setAttribute("aria-label", "Search quick commands");

  const categoriesEl = document.createElement("div");
  categoriesEl.className = "qc-cats";
  categoriesEl.setAttribute("role", "tablist");
  categoriesEl.setAttribute("aria-label", "Command categories");

  const listEl = document.createElement("div");
  listEl.className = "qc-list";

  const statusEl = document.createElement("p");
  statusEl.className = "mod-meta";

  root.append(intro, search, categoriesEl, listEl, statusEl);
  container.append(root);

  let category = "All";
  let query = "";
  let expandedId = "";
  const varValues = {};
  const commands = Array.isArray(context?.initialData?.commands)
    ? [...DEFAULT_COMMANDS, ...context.initialData.commands]
    : DEFAULT_COMMANDS;
  const categories = ["All", ...new Set(commands.map((c) => c.category))];

  function renderCategories() {
    categoriesEl.replaceChildren();
    for (const cat of categories) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mod-chip" + (cat === category ? " active" : "");
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(cat === category));
      btn.textContent = cat;
      btn.addEventListener("click", () => {
        category = cat;
        renderCategories();
        renderList();
      });
      categoriesEl.append(btn);
    }
  }

  function renderList() {
    const items = filterCommands(commands, query, category);
    listEl.replaceChildren();
    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "mod-meta";
      empty.textContent = "No matching commands.";
      listEl.append(empty);
      context?.reportHeight?.();
      return;
    }

    for (const cmd of items) {
      const details = document.createElement("details");
      details.className = "qc-item";
      if (expandedId === cmd.id) details.open = true;

      const summary = document.createElement("summary");
      summary.className = "qc-summary";
      const titleSpan = document.createElement("span");
      titleSpan.textContent = cmd.title;
      const catBadge = document.createElement("span");
      catBadge.className = "mod-tag";
      catBadge.textContent = cmd.category;
      summary.append(titleSpan, catBadge);
      summary.addEventListener("click", () => {
        expandedId = details.open ? "" : cmd.id;
      });

      const body = document.createElement("div");
      body.className = "qc-body";

      const preview = document.createElement("p");
      preview.className = "qc-prompt";
      preview.textContent = renderCommandTemplate(cmd.prompt, varValues);
      body.append(preview);

      for (const v of cmd.vars ?? []) {
        const label = document.createElement("label");
        label.className = "qc-var";
        label.textContent = v.name;
        const input = document.createElement("input");
        input.className = "mod-input";
        input.placeholder = v.placeholder;
        input.value = varValues[v.name] ?? "";
        input.addEventListener("input", () => {
          varValues[v.name] = input.value;
          preview.textContent = renderCommandTemplate(cmd.prompt, varValues);
        });
        label.append(input);
        body.append(label);
      }

      const actions = document.createElement("div");
      actions.className = "qc-actions";

      const insertBtn = document.createElement("button");
      insertBtn.type = "button";
      insertBtn.className = "mod-btn mod-btn-primary";
      insertBtn.textContent = "Insert into message";
      insertBtn.addEventListener("click", async () => {
        const text = renderCommandTemplate(cmd.prompt, varValues);
        const res = await context?.invokeRpc?.("composer.insert", { text, focus: true });
        statusEl.textContent = res?.ok
          ? `Inserted "${cmd.title}" into composer.`
          : `Ready: "${cmd.title}".`;
      });

      actions.append(insertBtn);
      body.append(actions);
      details.append(summary, body);
      listEl.append(details);
    }
    context?.reportHeight?.();
  }

  search.addEventListener("input", () => {
    query = search.value;
    renderList();
  });

  renderCategories();
  renderList();

  return () => {
    root.remove();
  };
}
