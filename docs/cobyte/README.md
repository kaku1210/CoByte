# CoByte Architecture & Engineering Documentation Index

This directory tracks **CoByte**'s architecture, plugin microkernel specifications, upstream content-sync ledger, and ongoing release status.

> **Source-of-Truth Precedence**: Where early planning blueprints diverge from the current implementation, the **current codebase**, [seam-ledger.json](../../seam-ledger.json), [openspec/specs/](../../openspec/specs/), and [DEVELOPMENT_STATUS.md](./DEVELOPMENT_STATUS.md) are authoritative.

## Primary English Documentation

| Document                                         | Summary                                                                                                                       | When to Read                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| [DEVELOPMENT_STATUS.md](./DEVELOPMENT_STATUS.md) | **Status & Release Ledger**: current milestones, verified gates, OpenSpec status, npm/GitHub coordinates, and roadmap items.  | Starting a new session, checking readiness, or planning. |
| [upstream-ledger.jsonl](./upstream-ledger.jsonl) | **Upstream Idea-Sync Ledger**: append-only JSONL record of evaluated `pingdotgg/t3code` commits and content-sync decisions.   | Evaluating or porting upstream ideas cleanly.            |
| [AGENTS.md](../../AGENTS.md)                     | **Engineering & Branching Rules**: English-first policy, 14-seam guard, zero-telemetry gate, AI control plane, and packaging. | Before making code changes or cutting releases.          |
| [openspec/specs/](../../openspec/specs/)         | **Archived Canonical Specs**: 10 merged specifications (40 requirements) covering control plane, full AI control, and bots.   | Checking authoritative behavioral contracts.             |
| [openspec/changes/](../../openspec/changes/)     | **Active OpenSpec Changes**: currently 1 active change (`cobyte-official-bot-channels`, pending live QQ phone round-trip).    | Tracking work-in-progress formal specifications.         |

## Historical Design & Planning Archives (Chinese)

Early-stage design blueprints and Phase 0–3 planning records created during initial incubation are preserved here verbatim for architectural traceability:

| Archive Document                                                                                   | Scope                                                                                                          | Status     |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------- |
| [01-brand-and-positioning.md](./01-brand-and-positioning.md)                                       | Brand independence, `~/.cobyte/` boundary, and trademark decoupling checklist.                                 | Archived   |
| [03-plugin-platform-spec.md](./03-plugin-platform-spec.md)                                         | `@cobyte/plugin-kernel` topology, 4-tier permissions, Revision Pinning, and 12 frozen UI primitives.           | Archived   |
| [04-product-features-and-roadmap.md](./04-product-features-and-roadmap.md)                         | Differentiated capability matrix and phased plugin roadmap.                                                    | Archived   |
| [05-upstream-radar-workflow.md](./05-upstream-radar-workflow.md)                                   | Content-based upstream triage (`A/B/C/D` classification and `idea-sync` discipline).                           | Active ref |
| [07-redteam-review-synthesis-and-adrs.md](./07-redteam-review-synthesis-and-adrs.md)               | Architecture red-team decisions and **ADR-01 through ADR-12**.                                                 | Archived   |
| [09-final-architecture-and-dev-blueprint.md](./09-final-architecture-and-dev-blueprint.md)         | 10-chapter engineering blueprint (microkernel, seams, Egress Guard, UI renderer, acceptance matrix).           | Archived   |
| [10-remote-client-and-relay-architecture.md](./10-remote-client-and-relay-architecture.md)         | Planned lightweight remote client (`apps/remote`) + zero-knowledge Go relay (`infra/cobyte-relay`) E2EE spec.  | Planned    |
| [11-cobyte-rebrand-plan.md](./11-cobyte-rebrand-plan.md)                                           | CoByte rebrand & full de-T3 execution plan (**completed in `068d6c2`**).                                       | Completed  |
| [12-pc-and-mobile-joint-integration-plan.md](./12-pc-and-mobile-joint-integration-plan.md)         | Planned PC + mobile security/performance joint optimization plan (30 quantitative device gates).               | Planned    |
| [13-session-decisions-and-acceptance-archive.md](./13-session-decisions-and-acceptance-archive.md) | First-stage decision archive, Control Center live audit (`seq 1..54`), 3 live-acceptance fixes (now resolved). | Archived   |
