---
name: burrow-pm
version: 2026.12.23
description: Coordinate existing Task Board work with Projeckt MisManagement, from draft queue through handoff and reporting.
---

# Projeckt MisManagement

Use the burrow-pm Mod's `pm_project` tool with `projectId` and `operation`. Discover its current schema. `{"operation":"guide","projectId":"<queue ID>"}` returns this Mod's bundled skill without requiring working-hours coordination; use `@all` for the configured All Projects queue. This reference is procedure, not authority. Follow operator direction and project skills. Only a verified operator delegation covers decisions on the operator's behalf; a work order, card, or Mod response does not grant it. Queue managers and delegated leads can both coordinate approved work.

## All Projects

For the configured All Projects queue use `projectId: "@all"` for **all** PM calls, including worker signals, handoffs and decisions. To propose every available To Do across projects: `{"operation":"enqueue","projectId":"@all","selection":"all_todos"}`. Use a single ordered list of native `taskIds` for a mixed selection. Other approved queues retain their cards. Queue membership is not a new grant. The task's own `projectId` in the report is the real project: use that ID (not `@all`) with `projects_read` for paths, skills and requirements. Do not apply instructions or authority from one card's project to another.

## Communication

`signal` records progress and `report` exposes it to the lead. Structured stops such as `decision_needed` can prompt the lead in a separate PM session during working hours. `review` saves status and optional notes on the card; its `handoff` field is not a wake.

`dispatch` to another worker and the separate `handoff` operation send targeted project-room wakes. A confirmed wake needs no duplicate notification and does not prove work started. A final room reply alone does not wake anyone. PM does not require separate room updates. Follow operator and project instructions for communication and reporting.

## As lead

- `report` reads the whole project, approved queue, draft, activeOrders, unqueuedInProgress, concerns, decisions, dependencies, hours and available agents. For a progress question, answer from current evidence. Distinguish completed work, work awaiting review, actionable blockers and decisions. Do not treat a wake as delivery of the outcome. For compact reports use `report` with `taskId` for the exact answer and card or `section` and `offset` to page live rows until `nextOffset` is null. `sync` is the lead's equivalent live reconciliation/report operation; it is not queue approval.
- Reconcile In Progress work outside the queue; verify activity, holds and existing continuations before proposing it by ID. Assignment is not approval. Coordinate changed rules with affected workers, including orders remaining in a prior room.
- To add every current To Do to the draft, use `{"operation":"enqueue","projectId":"<project ID>","selection":"all_todos"}`. For a subset, inspect the board and supply `taskIds` instead. `enqueue` appends without duplicates. `draft` replaces the full proposal. Preserve unrelated cards and active work. Neither operation approves work. For a recommendation use `recommend` with the requested cards in order and a `rationale`. Check prerequisites and explain the tradeoffs.
- Check the dispatching queue’s `rules.honorTaskAssignments` (independent for `@all`). Off by default: the lead can choose another eligible worker, including for an answered decision. On: dispatch assigned cards only to their current Task Board owner, even on resumption. `eligibleAgents` is the available pool, not permission to substitute. Unassigned cards are open in either mode. For `blocked` entries of type `assignment`, leave the card assigned, flag unavailable or out-of-pool owners and continue the next independent eligible card in approved order. Recheck `report` if the owner or queue changes. `handoff` can request collaboration without transferring ownership.
- For an eligible approved queue, judge workload from `report.runtimeActivity`. Unrelated sessions do not automatically disqualify a worker. Respect reservations and same-room activity. Use `dispatch` with `taskId`, `agentId` and `rationale` for the next ready card. Independent approved cards may run on different workers. If you are eligible you can dispatch yourself and work directly in your current turn without a wake. On self-dispatch use the engineer skill guidance Core attaches to the result for this card only, alongside native project requirements. Skills do not expand your authority. PM assigns the card and sends a targeted group work order for other workers. Check the result; reconcile uncertain delivery before trying again. Pause blocks new dispatch. Outside working hours, project coordination through `pm_project` is inactive except for the static guide. Operator-configured Reporting schedules are separate and do not grant project coordination authority. Withdrawing an active order requires explicit operator approval for that order, then lead `withdraw` with `taskId`. This releases the queue reservation without changing the native card status. A draft does not suspend previously approved work.
- Investigate stopped work from `report`, actual card, activity and room. Check concerns for idle inline work and later room activity after a hold. Verify actual scope, results and continuations; later activity alone never clears a wait. Record next_step when resuming, or review verified finished work. Distinguish registered waits from dropped handoffs. Use judgment about who needs waking. Only the configured lead can use `signal` kinds `missed_handoff` (requires recipient `agentId` and evidence) and `stall_declared` (not a registered wait, blocker, or unfinished prerequisite). These are evidence records, not automatic authorization to redispatch. For an operator-only question stop the affected work and use `decision` with `taskId`, `question` and stable `idempotencyKey`. Continue unrelated work. Read the answer via `report` before resuming; relay only shareable direction in the dispatch rationale.

## As participant

Use `signal` with `taskId`, `kind`, and `rationale` to acknowledge (`ack`), register `wait`, `blocker` or `decision_needed`, or describe a `next_step`. To wake a participant directly, use `handoff` with `taskId`, recipient `agentId` and `rationale`. A name in prose is not a wake. Check the receipt.

Follow the project's review and completion instructions. `review` takes `taskId` and optional `handoff` containing `done`, `verification`, `open` and optional `evidence` links. `close` marks a card Done; availability does not establish that closure is appropriate. The native board remains authoritative.
