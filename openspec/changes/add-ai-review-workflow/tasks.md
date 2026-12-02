## 1. Track 3a artifacts

- [x] 1.1 Specify independent milestone policies, the two-row Composer contract, model bindings and locale fallback in the proposal, design and capability delta.
- [x] 1.2 Supply the project Skill, two-stage decision matrix, packet and verdict format, reviewer access rules, versioned reuse and parent rework protocol.
- [x] 1.3 Document the boundary with Track 2 and the Track 3b acceptance examples for the integration owner.
- [x] 1.4 Validate this OpenSpec change in strict mode, check Skill metadata and document links, and verify the staged file scope and formatting.

## 2. Track 3b implementation after Track 2 merges

- [x] 2.1 Map both scoped milestone choices, one-time chat overrides, method bindings and their defaults to the merged settings and coordinator contracts.
- [x] 2.2 Wire the independent circular Composer button and two rows. Check client language selection, per-string English fallback, accessible label and the pending choice during an active task.
- [x] 2.3 Connect the owner's decision, evidence-return and parent rework flow. Exercise skip, single-pass and deep at both milestones, including Off plus an explicit one-time review. _(Verified via automated shared/server fixture tests; live provider runs remain NOT_RUN.)_
- [x] 2.4 Enforce isolated single-pass access and bounded deep permissions at dispatch. Exercise an unavailable binding, an interrupted response, read-only verification and a user-authorized repair. _(Verified via mocked HTTP & runtime tests; live provider runs remain NOT_RUN.)_
- [x] 2.5 Persist versioned receipts, join duplicate attempts, invalidate changed scope and feed distinct observed requests to the existing task model and cost accounting.
- [ ] 2.6 Demonstrate the multi-level return path, stale verdict handling and both localized workflows in the integrated client. Record observed permission, call-count, billing coverage and final acceptance evidence. _(Automated Chromium UI tests, multi-level routing tests, stale verdict tests, and fixture accounting tests PASS; live external provider walkthrough & interactive desktop sign-off remain NOT_RUN in this isolated worktree.)_

## Merge reviewer handoff

Start with the [merge reviewer handoff](handoff.md) for source locations and the product acceptance walkthrough. The [integration table](design.md#track-3b-integration-and-merge-handoff) identifies the owner and observable result for each boundary. Review the [capability delta](specs/ai-review-workflow/spec.md) alongside the [operator Skill](../../../.agents/skills/ai-review/SKILL.md).

The original Track 3a eight-file delivery at `de01fd9` passed strict OpenSpec validation, Skill metadata validation, local link and anchor checks, `vp fmt --check`, and the staged scope and whitespace checks.

Track 3b implementation on `feat/ai-review-runtime` wires the shared protocol, isolated single-pass HTTP transport, host-authoritative review runtime, MCP control handlers, task accounting projection, Settings pickers, 10-locale i18n catalogs, and independent circular Composer AI Review control with zero strict-seam violations (`node scripts/check-seams.ts --base 849c76c`). Automated unit, mocked-HTTP runtime, and Chromium browser tests pass; live external provider calls and interactive desktop product sign-off remain **NOT_RUN** and keep task 2.6 open until executed with live credentials.
