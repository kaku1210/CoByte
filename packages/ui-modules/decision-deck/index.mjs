// Zero-dependency on-demand One-Handed Decision Card Stack (ui.decision-deck).
// Aggregates pending approvals and questions into a thumb-zone card stack with explicit
// confirmation, while strictly enforcing SEC-04 high-risk desktop-only & read-only gates.

export const MODULE_ID = "ui.decision-deck";

const HIGH_RISK_PATTERN =
  /\b(?:egress-guard|firewall|unapproved\s+plugin|provider\s+secret|api[_ -]?key|storage_cleanup|database_reclaim|tunnel_action|terminal[_.: ]write|sudo\b|rm\s+-rf|format\s+disk|keyring|master\s+key)\b/iu;

/** Classify whether a pending card triggers SEC-04 high-risk desktop Control Center gating. */
export function classifyCardRisk(card) {
  const text = String(card?.text ?? "");
  const explicitHigh = card?.risk === "high" || card?.desktopOnly === true;
  if (explicitHigh || HIGH_RISK_PATTERN.test(text)) {
    return {
      level: "high",
      desktopOnly: true,
      reason:
        "High-risk host control-plane action (SEC-04): remote approval is blocked; approve in Desktop Control Center or deny.",
    };
  }
  return { level: "standard", desktopOnly: false, reason: "" };
}

/** Normalize pending approval and question cards passed from the host bridge. */
export function selectDecisionCards(data) {
  const raw = Array.isArray(data?.cards) ? data.cards : [];
  return raw.filter(
    (card) =>
      card &&
      typeof card.id === "string" &&
      (card.kind === "approval" || card.kind === "question") &&
      typeof card.text === "string",
  );
}

export function mount(container, context) {
  const root = document.createElement("section");
  root.className = "mod-root dd-root";

  const topBar = document.createElement("div");
  topBar.className = "mod-toolbar dd-top";

  const progressEl = document.createElement("span");
  progressEl.className = "mod-meta";

  const accessBadge = document.createElement("span");
  accessBadge.className = "mod-tag";

  topBar.append(progressEl, accessBadge);

  const stage = document.createElement("div");
  stage.className = "dd-stage";

  const feedbackEl = document.createElement("p");
  feedbackEl.className = "mod-meta";
  feedbackEl.setAttribute("role", "status");

  root.append(topBar, stage, feedbackEl);
  container.append(root);

  let cards = selectDecisionCards(context?.initialData);
  let access = context?.initialData?.access === "read" ? "read" : "chat";
  let pendingIds = new Set(
    Array.isArray(context?.initialData?.pendingRequestIds)
      ? context.initialData.pendingRequestIds
      : [],
  );
  let skippedIds = new Set();
  let activeCardId = "";
  let armedApproveId = "";
  let submitting = false;
  const answersByCard = new Map();
  let swipeStart = null;
  let swipeDir = "";

  function orderedCards() {
    const active = cards.filter((c) => !skippedIds.has(c.id));
    const skipped = cards.filter((c) => skippedIds.has(c.id));
    return [...active, ...skipped];
  }

  function currentCard() {
    const list = orderedCards();
    if (!list.length) return null;
    if (activeCardId) {
      const found = list.find((c) => c.id === activeCardId);
      if (found) return found;
    }
    activeCardId = list[0].id;
    return list[0];
  }

  function advanceCard(currentId, markSkipped) {
    if (markSkipped) skippedIds.add(currentId);
    armedApproveId = "";
    const list = orderedCards();
    const idx = list.findIndex((c) => c.id === currentId);
    const next = list[(idx + 1) % list.length];
    activeCardId = next && next.id !== currentId ? next.id : (list[0]?.id ?? "");
    render();
  }

  async function submitApproval(card, decision) {
    if (submitting || pendingIds.has(card.id)) return;
    const risk = classifyCardRisk(card);
    if (access === "read") {
      feedbackEl.textContent = "Read-only remote grant: cannot submit decisions.";
      return;
    }
    if (decision === "allow" && risk.desktopOnly) {
      feedbackEl.textContent = risk.reason;
      return;
    }
    submitting = true;
    feedbackEl.textContent =
      decision === "allow" ? "Queueing encrypted approval…" : "Queueing encrypted denial…";
    render();
    try {
      const res = await context?.invokeRpc?.("decision.approve", {
        requestId: card.id,
        decision,
      });
      if (!res?.ok) {
        feedbackEl.textContent = res?.error || "Host bridge rejected the decision.";
      } else {
        pendingIds.add(card.id);
        armedApproveId = "";
        feedbackEl.textContent =
          decision === "allow"
            ? "Approved once (queued via idempotent E2EE outbox)."
            : "Denied (queued via idempotent E2EE outbox).";
      }
    } finally {
      submitting = false;
      render();
    }
  }

  async function submitQuestion(card) {
    if (submitting || pendingIds.has(card.id)) return;
    if (access === "read") {
      feedbackEl.textContent = "Read-only remote grant: cannot submit answers.";
      return;
    }
    const answers = answersByCard.get(card.id) ?? {};
    const questions = Array.isArray(card.questions) ? card.questions : [];
    if (!questions.every((q) => String(answers[q.id] ?? "").trim())) {
      feedbackEl.textContent = "Select or type an answer for every question first.";
      return;
    }
    submitting = true;
    feedbackEl.textContent = "Queueing encrypted answer…";
    render();
    try {
      const res = await context?.invokeRpc?.("decision.answer", {
        requestId: card.id,
        answers,
      });
      if (!res?.ok) {
        feedbackEl.textContent = res?.error || "Host bridge rejected the answer.";
      } else {
        pendingIds.add(card.id);
        feedbackEl.textContent = "Answer queued via idempotent E2EE outbox.";
      }
    } finally {
      submitting = false;
      render();
    }
  }

  function render() {
    const list = orderedCards();
    const card = currentCard();
    const isReadOnly = access === "read";
    accessBadge.textContent = isReadOnly ? "Read-only grant" : "One-handed E2EE";
    accessBadge.className = "mod-tag" + (isReadOnly ? " dd-tag-warn" : "");

    stage.replaceChildren();
    if (!card) {
      progressEl.textContent = "0 pending decisions";
      const empty = document.createElement("div");
      empty.className = "doc-empty";
      empty.textContent = "All approvals and agent questions in this thread are clear.";
      stage.append(empty);
      context?.reportHeight?.();
      return;
    }

    const index = list.findIndex((c) => c.id === card.id);
    progressEl.textContent = `Decision ${index + 1} of ${list.length}`;

    const risk = classifyCardRisk(card);
    const inFlight = pendingIds.has(card.id) || submitting;

    const cardEl = document.createElement("article");
    cardEl.className =
      "dd-card" +
      (risk.desktopOnly ? " dd-card-high" : "") +
      (swipeDir === "left" ? " dd-swipe-left" : swipeDir === "right" ? " dd-swipe-right" : "");
    cardEl.dataset.requestId = card.id;
    cardEl.dataset.riskLevel = risk.level;

    // One-handed swipe gesture on standard approval cards: swipe right arms Allow confirmation,
    // swipe left skips to next card without destructive accidental approval.
    if (card.kind === "approval") {
      cardEl.addEventListener(
        "touchstart",
        (event) => {
          if (event.touches.length !== 1) return;
          const t = event.touches[0];
          swipeStart = { x: t.clientX, y: t.clientY };
          swipeDir = "";
        },
        { passive: true },
      );
      cardEl.addEventListener(
        "touchmove",
        (event) => {
          if (!swipeStart || event.touches.length !== 1) return;
          const t = event.touches[0];
          const dx = t.clientX - swipeStart.x;
          const dy = Math.abs(t.clientY - swipeStart.y);
          if (dy > 28 && Math.abs(dx) < 24) {
            swipeStart = null;
            swipeDir = "";
            return;
          }
          const nextDir = dx > 36 ? "right" : dx < -36 ? "left" : "";
          if (nextDir !== swipeDir) {
            swipeDir = nextDir;
            cardEl.classList.toggle("dd-swipe-right", swipeDir === "right");
            cardEl.classList.toggle("dd-swipe-left", swipeDir === "left");
          }
        },
        { passive: true },
      );
      cardEl.addEventListener("touchend", () => {
        const finalDir = swipeDir;
        swipeStart = null;
        swipeDir = "";
        if (finalDir === "left") {
          advanceCard(card.id, true);
        } else if (finalDir === "right" && !risk.desktopOnly && !isReadOnly && !inFlight) {
          armedApproveId = card.id;
          feedbackEl.textContent = "Tap Confirm allow to authorize once.";
          render();
        } else {
          cardEl.classList.remove("dd-swipe-left", "dd-swipe-right");
        }
      });
    }

    const head = document.createElement("div");
    head.className = "dd-card-head";
    const kindTag = document.createElement("span");
    kindTag.className = "mod-tag";
    kindTag.textContent = card.kind === "approval" ? "Approval" : "Agent question";
    head.append(kindTag);

    if (risk.desktopOnly) {
      const gateTag = document.createElement("span");
      gateTag.className = "mod-tag dd-tag-danger";
      gateTag.textContent = "Desktop Control Center required";
      head.append(gateTag);
    } else if (inFlight) {
      const queuedTag = document.createElement("span");
      queuedTag.className = "mod-tag";
      queuedTag.textContent = "Queued";
      head.append(queuedTag);
    }

    const bodyText = document.createElement("p");
    bodyText.className = "dd-prompt";
    bodyText.textContent = card.text;

    cardEl.append(head, bodyText);

    if (risk.desktopOnly) {
      const warn = document.createElement("p");
      warn.className = "dd-gate-note";
      warn.textContent = risk.reason;
      cardEl.append(warn);
    }
    if (isReadOnly) {
      const roNote = document.createElement("p");
      roNote.className = "dd-gate-note";
      roNote.textContent =
        "This remote session has read-only access. Switch to Desktop to approve.";
      cardEl.append(roNote);
    }

    if (card.kind === "approval") {
      const actions = document.createElement("div");
      actions.className = "dd-actions";

      const denyBtn = document.createElement("button");
      denyBtn.type = "button";
      denyBtn.className = "mod-btn dd-btn-deny";
      denyBtn.disabled = inFlight || isReadOnly;
      denyBtn.textContent = "Deny";
      denyBtn.addEventListener("click", () => void submitApproval(card, "deny"));

      const skipBtn = document.createElement("button");
      skipBtn.type = "button";
      skipBtn.className = "mod-btn";
      skipBtn.disabled = list.length <= 1;
      skipBtn.textContent = "Next card";
      skipBtn.addEventListener("click", () => advanceCard(card.id, true));

      if (armedApproveId === card.id && !risk.desktopOnly && !isReadOnly) {
        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "mod-btn mod-btn-primary dd-btn-confirm";
        confirmBtn.disabled = inFlight;
        confirmBtn.textContent = "Confirm allow";
        confirmBtn.addEventListener("click", () => void submitApproval(card, "allow"));

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "mod-btn";
        cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", () => {
          armedApproveId = "";
          feedbackEl.textContent = "";
          render();
        });
        actions.append(cancelBtn, confirmBtn);
      } else {
        const allowBtn = document.createElement("button");
        allowBtn.type = "button";
        allowBtn.className = "mod-btn mod-btn-primary";
        allowBtn.disabled = inFlight || isReadOnly || risk.desktopOnly;
        allowBtn.textContent = risk.desktopOnly ? "Desktop only" : "Allow once";
        allowBtn.addEventListener("click", () => {
          if (risk.desktopOnly || isReadOnly) return;
          armedApproveId = card.id;
          feedbackEl.textContent = "Confirm to send signed approval.";
          render();
        });
        actions.append(denyBtn, skipBtn, allowBtn);
      }
      cardEl.append(actions);
    } else {
      const questions = Array.isArray(card.questions) ? card.questions : [];
      const currentAnswers = answersByCard.get(card.id) ?? {};
      const formWrap = document.createElement("div");
      formWrap.className = "dd-questions";

      for (const q of questions) {
        const qBox = document.createElement("div");
        qBox.className = "dd-question";
        const qTitle = document.createElement("p");
        qTitle.className = "dd-q-label";
        qTitle.textContent = q.text;
        qBox.append(qTitle);

        if (Array.isArray(q.options) && q.options.length) {
          const pillGroup = document.createElement("div");
          pillGroup.className = "dd-pills";
          pillGroup.setAttribute("role", "radiogroup");
          pillGroup.setAttribute("aria-label", q.text);
          for (const opt of q.options) {
            const chosen = currentAnswers[q.id] === opt;
            const pill = document.createElement("button");
            pill.type = "button";
            pill.className = "mod-chip dd-pill" + (chosen ? " active" : "");
            pill.setAttribute("role", "radio");
            pill.setAttribute("aria-checked", String(chosen));
            pill.disabled = inFlight || isReadOnly;
            pill.textContent = opt;
            pill.addEventListener("click", () => {
              answersByCard.set(card.id, { ...currentAnswers, [q.id]: opt });
              render();
            });
            pillGroup.append(pill);
          }
          qBox.append(pillGroup);
        } else {
          const input = document.createElement("input");
          input.className = "mod-input";
          input.setAttribute("aria-label", q.text);
          input.disabled = inFlight || isReadOnly;
          input.value = currentAnswers[q.id] ?? "";
          input.addEventListener("input", () => {
            answersByCard.set(card.id, { ...currentAnswers, [q.id]: input.value });
          });
          qBox.append(input);
        }
        formWrap.append(qBox);
      }

      const actions = document.createElement("div");
      actions.className = "dd-actions";
      const skipBtn = document.createElement("button");
      skipBtn.type = "button";
      skipBtn.className = "mod-btn";
      skipBtn.disabled = list.length <= 1;
      skipBtn.textContent = "Next card";
      skipBtn.addEventListener("click", () => advanceCard(card.id, true));

      const sendBtn = document.createElement("button");
      sendBtn.type = "button";
      sendBtn.className = "mod-btn mod-btn-primary";
      const ready = questions.every((q) => String(currentAnswers[q.id] ?? "").trim().length > 0);
      sendBtn.disabled = inFlight || isReadOnly || !ready;
      sendBtn.textContent = "Send answer";
      sendBtn.addEventListener("click", () => void submitQuestion(card));

      actions.append(skipBtn, sendBtn);
      cardEl.append(formWrap, actions);
    }

    stage.append(cardEl);
    context?.reportHeight?.();
  }

  const unsubscribe = context?.onUpdate?.((update) => {
    if (update?.data) {
      cards = selectDecisionCards(update.data);
      access = update.data.access === "read" ? "read" : "chat";
      pendingIds = new Set(
        Array.isArray(update.data.pendingRequestIds) ? update.data.pendingRequestIds : [],
      );
      if (activeCardId && !cards.some((c) => c.id === activeCardId)) {
        activeCardId = "";
        armedApproveId = "";
      }
      render();
    }
  });

  render();
  return () => {
    unsubscribe?.();
    root.remove();
  };
}
