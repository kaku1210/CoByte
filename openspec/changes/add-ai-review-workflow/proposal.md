# Independent AI review at design sign-off and feature delivery

## Why

A sound plan can still produce a faulty implementation. A verified, local change can also cost more to send to a second model than it takes to check in the parent session. Users need to choose when an independent reviewer is worth calling at each milestone, including in an ordinary chat.

## What Changes

- Give the coordinator and executors a project [`$ai-review` Skill](../../../.agents/skills/ai-review/SKILL.md). It defines how to select a method, prepare evidence, obtain an independent verdict and return findings to the owner.
- Specify two independent review policies. Each defaults to Auto and can be set to Off, Single-pass review or Deep review. An explicit request in chat can review the current artifact once.
- Define when an existing verdict still applies and how parents use it when accepting or returning work. This allows several agents to rely on one review of the same version.
- Specify the two-row Composer control, Settings bindings, localized prompts and runtime receipts for Track 3b. Track 3a delivers the written contract and the Skill. Track 3b connects them after Track 2 merges.

## Capabilities

### New Capabilities

- `ai-review-workflow` covers milestone policies, independent reviewer access, review evidence, scoped verdicts and parent acceptance.

### Modified Capabilities

None. The existing [coordinator proposal](../add-coordinator-auto-routing/proposal.md) supplies execution routing and task accounting. A review contributes its attempts to that task.

## Impact

Track 3a adds files under this change and the project Skill directory. A host with an appropriate reviewer connection can use the Skill directly. A host that cannot establish isolation can still prepare the packet and report the outstanding handoff. The [merge reviewer handoff](handoff.md) maps the button, Settings and provider call to source locations and includes an end-to-end acceptance walkthrough. The [requirements](specs/ai-review-workflow/spec.md) and [task checklist](tasks.md) separate document acceptance from observable product acceptance.
