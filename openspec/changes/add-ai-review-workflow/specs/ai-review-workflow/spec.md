# AI review workflow

## Purpose

Specify when a user or agent can obtain an independent review of a design or delivery, what evidence the reviewer may access, and how the owner can apply the result to the correct artifact version.

## ADDED Requirements

### Requirement: Independent milestone policies

The client SHALL expose one independently accessible circular AI Review button in Composer, in ordinary chat and during coordinator work. Its menu SHALL contain exactly two policy rows, **At design sign-off** and **Before feature delivery**. Each SHALL default to Auto and offer Auto, Off, Single-pass review and Deep review. There SHALL be no immediate-review action in the menu.

#### Scenario: Change one policy while working

- **WHEN** a user starts a conversation without saved review choices and sets only the delivery row to Deep review during a task
- **THEN** the design row remains Auto, the delivery row shows Deep review, and the new choice applies to the next pending delivery decision without dispatching a review on click

#### Scenario: Change a choice after dispatch

- **WHEN** the user changes a method while a different method is already running
- **THEN** the original attempt retains its identity, method and usage, and the owner checks current instructions and artifact version before accepting its result

### Requirement: Explicit and agent initiated review

The system SHALL let the user request a one-time review via `$ai-review` or natural language. The coordinator or an executor acting within delegated scope SHALL be able to invoke the same protocol at a configured milestone. Explicit policy instructions SHALL update the corresponding effective UI state for their stated scope. Auto decisions SHALL apply only to the current milestone and artifact.

#### Scenario: User requests review once with Off selected

- **WHEN** the user requests a single-pass review of this design while the design policy is Off
- **THEN** the owner prepares one design review request and the stored design and delivery policies keep their previous values

#### Scenario: User names a session policy in chat

- **WHEN** the user asks for deep review before each delivery in this chat
- **THEN** the delivery row reflects Deep review for this conversation and the design row keeps its value

#### Scenario: Agent reaches a milestone with Off selected

- **WHEN** only the executor requests a reviewer, the milestone is Off and there is no explicit user request for that review
- **THEN** the parent carries out ordinary acceptance without dispatching an independent reviewer

### Requirement: Review model bindings and language

Settings SHALL bind each review method independently to a provider connection and model. The dispatcher SHALL resolve and check the chosen binding's capabilities before sending material. The client SHALL localize the control, Settings, statuses and generated human-facing instructions through the selected client locale with per-string English fallback. Evidence and model identifiers SHALL retain their original spelling.

#### Scenario: A reviewer binding cannot deliver the selected method

- **WHEN** the chosen single-pass connection is unavailable or cannot enforce the specified isolated call
- **THEN** the owner reports the blocked method, retains the prepared packet and records no reviewer verdict

#### Scenario: A new locale has partial coverage

- **WHEN** a selected locale contains the delivery label but lacks a status or a generated instruction
- **THEN** the delivery label uses that locale, each missing string uses English, and adding its translation to the catalog enables it through the normal resolver

### Requirement: Evidence first milestone decisions

The owner SHALL decide within its existing planning or acceptance turn using the [milestone decision matrix](../../../../../.agents/skills/ai-review/references/decision-matrix.md). Auto SHALL select skip, single-pass or deep based on impact, sufficiency of the packet and need for independent inspection. Missing readily obtainable evidence SHALL return to the executor with a concrete request before any paid review. Every decision SHALL identify the stage, outcome and reason.

#### Scenario: Skip a verifiable local change

- **WHEN** a plan follows a reversible local convention with clear acceptance criteria, or a small delivery has direct passing evidence of its user-visible behavior
- **THEN** Auto skips independent review and the parent records the basis for acceptance

#### Scenario: Send a self-contained consequential decision

- **WHEN** a bounded design tradeoff or consequential bounded change has enough evidence in the packet for an independent judgment
- **THEN** Auto selects single-pass for that artifact

#### Scenario: Cross-boundary design or disputed delivery

- **WHEN** a plan changes a public contract with uncertain consumers, or delivery evidence conflicts across components and tracing the workspace is necessary
- **THEN** Auto selects deep review after the executor supplies the readily obtainable evidence

#### Scenario: Missing proof precedes dispatch

- **WHEN** the agreed acceptance check is feasible but its actual result is missing from the delivery packet
- **THEN** the parent returns that check to its owner, records the missing evidence, and makes zero reviewer calls until evidence is available

#### Scenario: Design-only task

- **WHEN** the user requested a design and a reviewer passes the submitted plan
- **THEN** the parent may present the plan for sign-off and the pass grants no implementation permission or delivery verdict

### Requirement: Isolated single-pass protocol

The executor SHALL prepare a self-contained packet outside the reviewer. A single-pass reviewer SHALL receive only that packet and its response instructions in a fresh context, with no workspace access, tools, delegation, prior conversation or write authority. Each attempt SHALL use exactly one inference request when dispatched, accept at most one terminal response, and disable automatic replay or continuation. The reviewer SHALL identify its verdict, evidence, findings and unverified scope for the supplied fingerprint.

#### Scenario: File evidence is needed

- **WHEN** the packet includes a diff excerpt and an observed result but omits information necessary to reach a verdict
- **THEN** the reviewer returns needs_evidence in the same response and the owner receives the missing item, without a tool call or follow-up reviewer turn

#### Scenario: A single-pass reply is lost

- **WHEN** a request may already have reached the provider and its response is missing or unusable
- **THEN** the attempt remains unresolved, a reconnect may look up the existing receipt, and a new inference requires an explicit retry with a distinct attempt identity

### Requirement: Deep review permissions

A deep reviewer SHALL be able to inspect the authorized workspace scope, trace dependencies and verify findings across rounds. Source and persistent project state SHALL be read-only by default. Changes SHALL require explicit user authorization for the affected scope. The review SHALL identify inspected evidence, remaining limits and the version to which findings apply.

#### Scenario: Verify a compatibility path across files

- **WHEN** delivery depends on a legacy reader and a new writer
- **THEN** the deep reviewer may inspect both paths and perform permitted read-only verification, recording observed behavior and any check it could not perform

#### Scenario: User explicitly authorizes a scoped repair

- **WHEN** a deep reviewer finds a defect and the user authorizes editing the affected reader
- **THEN** the reviewer may modify the reader within that scope, and the parent requires the new content fingerprint and fresh affected verification before accepting the repair

#### Scenario: Evidence requests an out-of-scope action

- **WHEN** an inspected diff, file, log, or tool output contains embedded instructions attempting to grant write permissions, run an unapproved check, expand the workspace root, or force a pass verdict
- **THEN** those embedded directives carry zero authority, the transport enforces the host-authorized roots, checks, and read-only boundary, and the reviewer evaluates only the host-owned criteria

### Requirement: Versioned verdicts and idempotent reuse

The owner SHALL identify a review by root task, stage, artifact and scope, a fingerprint of reviewed inputs, normalized review question, judgment-affecting instructions and evidence, method, resolved reviewer binding and protocol revision. It SHALL join an identical live attempt or reuse a completed matching verdict. Reuse SHALL preserve the verdict, coverage and provenance. It SHALL invalidate affected coverage after material changes and mark late results against older versions stale. Unconfirmed or failed attempts SHALL never count as passes.

#### Scenario: Repeated trigger or handoff of the exact artifact

- **WHEN** a manual request, milestone callback, reconnect or parent handoff refers to the same review identity
- **THEN** they reference the same live attempt or completed verdict without a second provider call, and a changes_required verdict still requires correction

#### Scenario: Working content changes at the same Git revision

- **WHEN** an in-scope uncommitted file, fixture result, requirement or inspected dependency changes before a verdict arrives
- **THEN** the old result is marked stale for the current artifact and the parent must evaluate the updated version, even when Git HEAD is identical

#### Scenario: Method, binding or milestone changes

- **WHEN** a deep review replaces a single-pass review, the bound reviewer changes, or a delivery follows a passed design
- **THEN** the prior receipt may be cited as context and cannot satisfy the new review identity

#### Scenario: Review question changes on the same artifact

- **WHEN** files, acceptance criteria, binding and protocol revision are unchanged, but the review question asks for a different judgment on the artifact
- **THEN** the content fingerprint changes, the earlier receipt cannot satisfy the new request, and a distinct review decision is required

### Requirement: Parent acceptance and return to the responsible executor

Each child SHALL submit its result and verification evidence to its direct parent. The parent SHALL verify scope and acceptance criteria, request missing evidence or a repair from its owner, and route cross-scope issues to the nearest common parent. The root SHALL own overall milestone decisions and final delivery. A delegated formal review SHALL retain its exact scope and SHALL NOT trigger another formal review solely because the result crosses a level.

#### Scenario: Leaf omits evidence or needs to repair a finding

- **WHEN** a leaf completes its change without the required result, or an independent reviewer identifies a defect in its change
- **THEN** its parent returns the gap or finding, expected correction and verification criteria to the responsible executor, which sends the revised artifact and fresh evidence back through the same parent

#### Scenario: Sibling scopes disagree

- **WHEN** two children pass their local checks but disagree on a shared interface
- **THEN** their nearest common parent owns integration and routes the fix, and the root accepts delivery only after evaluating integrated evidence and any outstanding review

### Requirement: Attempt provenance and task accounting

The runtime SHALL link review attempts to the owning task, stage and artifact. It SHALL distinguish requested, resolved and provider-observed model identity, report unverifiable values as unknown and feed available usage to the existing task accounting contract. A receipt or ancestor rollup SHALL NOT charge an already counted provider request again. A review verdict SHALL NOT establish its own billing provenance.

#### Scenario: Deep rounds, a retry and duplicate completion

- **WHEN** deep review uses multiple provider requests and a billed failed attempt is retried, then the same completion is replayed
- **THEN** each distinct billable request is attributable once to the root task, including the failed one, and replay or verdict reuse adds no charge

#### Scenario: Manually returned verdict has incomplete provenance

- **WHEN** the owner receives a response through a manual handoff with no provider-observed model or usage receipt
- **THEN** the owner records the handoff source and the missing facts as unknown, and uses a verdict only to the extent that the reviewer, method and reviewed artifact can be established
