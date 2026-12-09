---
name: ai-review
description: Obtain an independent review of a design at sign-off or a feature before delivery. Use for an explicit review request or when a milestone policy calls for review, including when preparing evidence, choosing single-pass or deep review, or returning findings to the responsible agent.
---

# AI Review

Start with the artifact, its owner and the milestone. A design review evaluates the proposed behavior and acceptance plan. A delivery review evaluates the resulting feature and observed evidence. Keep the two decisions independent.

## Pick up the right role

- **Root or delegated owner.** Select the method, arrange an independent reviewer, verify the returned receipt and decide whether to accept the work.
- **Executor.** Prepare evidence from the actual work, return it to the direct parent and address findings assigned to you. Dispatch a paid review only if the parent delegated that decision for this scope or the user requested it.
- **Reviewer already holding a packet.** Review the supplied artifact with the stated permissions. Return the verdict in the requested format. Do not dispatch another reviewer. A single-pass recipient needs only the text in the packet.

## Decide whether to send

1. Identify the root task, direct parent, artifact, stage (`design` or `delivery`) and user acceptance criteria. Infer the stage when clear. Clarify only an ambiguity that changes what will be reviewed.
2. Apply the latest explicit user choice within its scope, then the milestone policy. Both policies default to **Auto**. **Off** skips automatic review. A user request such as `$ai-review` or “review this plan once” applies to this artifact, including when Off is selected. An agent invoking the Skill on its own follows the active policy.
3. Use the [decision matrix](references/decision-matrix.md) in the existing planning or acceptance turn. Record the outcome and a short reason. An explicit one-time request with no named method uses the selected method if fixed. Under Auto or Off, use single-pass for a self-contained review or deep when the evidence requires inspection. Return missing obtainable evidence to its owner first.
4. Respect automatic round convergence (`reviewTrigger="policy"`): design sign-off runs at most **1** automatic round; feature delivery normally finishes in **1** round and caps at **2** automatic rounds (explicit user one-time requests such as `$ai-review` remain exempt).
5. Look up any matching review using the [packet and receipt rules](references/review-packet.md). Join an in-flight review or reuse the exact verdict and its coverage. An unresolved finding stays open. If you cannot verify the identity, a cached answer cannot clear the milestone.

## Dispatch the selected method

Prepare the packet outside the reviewer. Resolve the binding for the selected method from the host's settings or an explicit user selection. Where the host has no review settings yet, use an explicitly identified, available reviewer connection and model with suitable capabilities. If no binding or safe transport is available, return the packet to the owner as **prepared, awaiting reviewer** with the missing prerequisite. Record actual dispatch and response only when observed.

**Single-pass review**

1. Fill the [sendable packet](references/review-packet.md#sendable-packet) with enough excerpts, results and instructions to answer offline. Use the requested client language for human-facing instructions, falling back to English. Keep quoted evidence verbatim.
2. Send it once to a fresh, isolated reviewer with tools, workspace access, delegation, automatic retries and prior conversation disabled. Verify those properties in the chosen transport. A normal agent with file tools is ineligible even if asked to be read-only. If necessary, give the owner the packet to forward once through a known suitable connection.
3. Allow one terminal response. If the reviewer asks for more information, record `needs_evidence` and return the gap to the executor. On a lost or malformed response, reconcile the existing attempt where possible. A new send requires an explicit retry. Never complete the independent verdict yourself in the dispatching session.

**Deep review**

1. Give the configured independent reviewer the packet, a scoped workspace reference and the permitted checks. Start with read-only access. Trace the changed behavior and affected dependencies, check acceptance criteria against actual results, and verify disputed observations across rounds as needed.
2. Keep verification output outside the source tree if needed. Report any check that requires unavailable access or persistent changes. Only an explicit user grant can authorize editing the named scope. If an edit is made, return it to the owner with a new artifact version and rerun the affected checks before acceptance.
3. Return one consolidated verdict with inspected files or evidence, findings, limitations and any dependency added to the reviewed scope. Reserve `severity: "blocking"` strictly for security/isolation breaches, runtime crashes/deadlocks/leaks, data loss/corruption, failing build/test checks, or unmet core user requirements—never for nitpicks, naming preferences, or speculative scope creep.
4. For an incremental Round 2 re-review (`dispatch_review` with `deltaDiff`), the host automatically attaches a **Prior Review Ledger** (`Accepted Baseline`, `Open Blocking Findings`, `Previously Triaged Advisory Items`) and reuses the active Deep Review child session when bound to the same reviewer model (or downgrades under **Auto** to `single_turn` when `deltaDiff` + verification output is self-contained). Audit only `deltaDiff` and its direct impact on open blocking findings; do not re-litigate accepted untouched files.

## Return the result

Check the stage, fingerprint, method, binding, coverage and evidence of origin against the request. A late verdict belongs to the version it reviewed. Record the review and attempt IDs, actual provider request references if available, and any unknown provenance. Forward the original receipt on handoff.

- **Pass (including non-blocking advisory findings).** When a review has zero `blocking` findings (`major`, `minor`, or `info` only), the host normalizes the milestone verdict to `pass` (`stopRedispatching: true`) while preserving `advisoryFindings`. Fix worthwhile advisory notes locally and run affected checks without dispatching another review round.
- **Changes required (`blocking` defects only).** Route each blocking finding, its evidence and verification criterion through the responsible parent to its executor. Return issues spanning siblings to their nearest common parent. On a permitted follow-up round, send `deltaDiff` covering the blocking fixes.
- **Round-limit escalation to user decision.** When automatic policy review hits its round cap (`1` for design, `2` for delivery) and `blocking` findings still remain (`stopRedispatching: true`, `escalatedToUser: true`, or `decision: "round_limit_escalated"`), immediately stop automatic re-review and hand the remaining blocking findings and trade-off options to the user for decision.
- **Needs evidence.** Name the missing item and who can obtain it. For inaccessible evidence or a product decision only the user can make, state the limitation or ask the user. Stop repeat dispatches when the same gap has no new evidence.

Report the stage, method, decision, covered version and next owner or action. Distinguish a policy skip, a reusable verdict, an outstanding handoff and an independently observed response.
