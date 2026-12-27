# PM server redesign contract

## Management scope

`@all` is a management key only. `configure` for `@all` includes `projectIds`, the exact set displayed to the operator. Stale lists are rejected. Membership is not extended on project creation. One draft, recommendation, approval, pause, set of reservations and dispatch order spans the member projects. Native projects, task IDs and project associations stay untouched. `all_todos` excludes cards already approved or awaiting decisions in another in-hours scope. Explicit conflicting approvals fail. Inactive scopes do not reserve cards or agents across queues or impose their legacy questions. Cards retain their original project on work orders, decision records, snapshots, pins, reports and prerequisite checks. All Projects requires matching Core support for verified configuration and task-bound room wakes. Individual project views keep their original API.

## Operator routes

`GET /state` returns `{ok,state:{revision,projects,templates,...}}`. Each configured project includes `rules`, `draft` (null or a complete array, including an empty array), approved `queue`, `activeOrders` (`active` is a legacy projection of the first order), and fresh `snapshot.tasks`. Board read failures set `snapshot:null` and `boardError`. `GET /options` returns Core project inventory with `skillIds`, native agents and project rooms. PM does not write Core Project Skills.

For either queue type, `configure` stores `rules.skillAssignments` as an array of `{scope:"assignee",skillIds:string[],agentId?:string}`. One shared row omits `agentId`; an eligible room member (including an eligible lead) may have one additional row. Use unique nonempty IDs per row. Send `[]` to clear. Legacy configurations default to `[]`; once set, omission is rejected. Nonempty assignments require Core-provided `request.auth.projectSkillAssignments === true`, not a body flag. Core owns skill verification and delivery. `managementSkillIds` remains lead-only.

A successful inline self-dispatch returns top-level `projectSkillBinding:{projectId,taskId,directiveScope}` even in the compact write receipt. Core verifies the native card and queue scope before attaching guidance. Other assignments use the existing task-bound room wake.

All `/operator` POSTs use `{action,input,revision}` and reject stale revisions. Operator authentication is required when Core enables it. Mutations are serialized within the one PM host for a settings store.

| Action | Input | Effect |
| --- | --- | --- |
| `saveTemplate` | `{name,questions,id?}` | Create without ID, edit with an existing ID. Duplicate by omitting ID. Questions retain the IDs supplied by the editor. |
| `deleteTemplate` | `{id}` | Delete from the shared library and clear matching project defaults. Saved card snapshots are unchanged. |
| `configure` | `{projectId,leadAgentId,channelId,agentIds?,mode,scope?,timezone,hours,instructions?,overrideStandingRules?,managementSkillIds?,skillAssignments?,defaultTemplateId?}` | Save PM rules. No display name is required. Null clears the default template. Delegated mode requires written scope. Core verifies and registers the operator submission. The UI edits shared Project Skills separately through Core. |
| `enqueue` | `{projectId,taskIds}` | Append selected IDs to draft (or current approved queue when no draft exists), deduplicating without moving existing IDs. |
| `draft` | `{projectId,taskIds}` | Replace the complete draft, including an intentionally empty order. |
| `requestRecommendation` | `{projectId,taskIds}` | Request a recommendation for these exact members. Neither draft nor approval changes. |
| `queue` | `{projectId,taskIds}` | Approve exactly these IDs in this order after answer checks; clear draft/recommendation. An active reservation cannot be dropped this way. A parked decision resumption must retain its queue entry. |
| `approve` | `{projectId,taskId,kind:"withdraw",reason}` | Allow the lead to withdraw this specific reservation. Does not itself release work. |
| `pause`, `resume` | `{projectId}` | Control new dispatch only. Existing work and structured stop notifications remain visible. |

The legacy `answers` and `pin` mutations remain project-scoped. Answer saves read the actual card and validate its template. Withdrawal approval remains bound to the exact active reservation; closure approval is removed. Old closure settings and close approvals are retired on state read; historical evidence is retained.

## Templates and legacy cards

A question is `{id,label,requirement}` where requirement is `optional`, `save` or `queue`. IDs must be unique within a template. A saved native card template is `{id,name,questions}` under `metadata.burrowPm.template`. This snapshot wins over the library and project defaults. An explicit `template:null` means no questions; a malformed snapshot fails closed. A card with no template field uses legacy `rules.questions`, which are preserved when the new Settings form saves without that field. Defaults select templates in the native editor; they do not silently apply to existing cards.

Answer saves enforce `save` requirements. Approval and dispatch enforce both `save` and `queue` requirements using the live card snapshot and native answers, falling back to legacy saved answers. Direct native card saves belong to Core and its task-editor contribution; PM cannot intercept unrelated Core writers.

## Lead and worker operations

`guide` returns the bundled usage skill without reading project data or waking agents. Only the trusted configured lead can `report`, `sync`, `draft`, `enqueue`, `recommend`, `dispatch`, `withdraw` or request `decision`. `report` prioritizes live work. Large reports return `compact:true`, summary fields and `omitted` names. Request exact card and decision with `taskId`; use `section` and zero-based `offset` to page live rows (follow `nextOffset` until null). An oversized single row is flagged rather than silently truncated. The `tasks` section includes archived cards. A write returns a receipt, not a whole project history. Native inventory and every card/prerequisite are checked for project ownership.

For conversational requests, the lead uses structured calls, for example:

```json
{"operation":"enqueue","projectId":"project-1","selection":"all_todos"}
```

```json
{"operation":"draft","projectId":"project-1","taskIds":["two","one"]}
```

`selection:"all_todos"` selects current unarchived native To Dos; it is mutually exclusive with `taskIds`. These operations never approve work or dispatch. Repeated enqueue calls do not duplicate IDs. PM has no prose parser, command inference, recipient inference or historical transcript scan.

Unarchived Backlog, To Do and In Progress cards can be selected. `unqueuedInProgress` identifies work to reconcile; a changed inventory prompts the lead, never authorizes dispatch. With assignment protection off, a lead may resume an answered order on a different eligible worker. Settings changes preserve orders and original delivery rooms. A project direction change prompts the current lead on the next management cycle; Core confirms direction after the configure response. Previously captured turns do not change retroactively.

`configure` accepts boolean `honorTaskAssignments`. New and legacy queues default to false; omission on update preserves the stored value. `@all` is independent of the native project. When true, only the live owner can be dispatched on an assigned card (including inline and answered work); unassigned cards remain open. A free owner retains priority regardless of the lead’s choice. Do not use a different worker to jump the queue. An explicit `handoff` requests help, never a change of assignee.

The lead’s `eligibleAgents` is the queue-wide pool. `blocked` entries of type `assignment` identify `taskId`, `agentId`, `link`, and `reason` (`owner_busy`, `owner_unavailable`, `owner_out_of_pool`). A targeted report includes `assignmentBlock` and `honorTaskAssignments`. PM skips such cards in place, without bypassing dependencies. Ready cards with unavailable or excluded owners prompt the lead even if no worker can run. A mismatch returns `task_owner_required` before admission. The board write checks the native snapshot and omits the owner field on protected assigned cards. A definite snapshot conflict releases the unsent reservation; re-read before retrying. For protected room dispatch PM checks ownership again immediately before sending. Board writes and group admission remain separate Core operations.

Both queue-only and delegated modes may dispatch the next eligible approved card. PM still checks pause, hours, live native lead/worker membership, eligible worker configuration, same-room activity, distinct card and worker reservations, prerequisite completion, template answers and expected native task snapshots. Reorders that retain active work do not replace or duplicate its reservation. An eligible lead can assign themselves: only the exact calling run is excluded from availability checks. The tool records an inline receipt and returns the work directly, without a room self-wake. For other workers, board assignment precedes the targeted work order; ambiguous delivery retains the slot and is not automatically replayed.

The lead judges workload from `report.runtimeActivity`, not from global idleness. `eligibleAgents` and prompt candidates exclude reserved workers and those with another running, cancelling or response-pending run in the destination room. Unrelated or unscoped activity alone is not a conflict. PM uses Core’s `groupChannelId` when present, otherwise the exact legacy `group-<roomId>` or rotated `group-<sha256(roomId)>-<generation UUID>` session format. Completion records expose only the session ID for room matching; keep the latest per room and worker across rotations. A live inline receipt run also defers its own handoff check.

Lead notices use disabled one-time prompt jobs targeting only the lead in the selected room. Persist the job ID before manual trigger. Reconcile lost receipts through job runs; retry only that same once job. No private fallback. The short notice and response are shared. The lead-only report carries `leadBrief`; recheck live state before acting. Previously admitted private turns can finish in place.

The lead or current assignee may use `review` with optional `{handoff:{done,verification,open,evidence?}}`, or `close`. These preserve native permissions and snapshot checks but impose no PM source-status, closure-role, validation or operator-approval gates. A supplied handoff must be well formed and persist before the Review status write. Native external Review/Done/cancellation/archive/deletion releases active work; a delivered card leaving In Progress or changing assignee also releases it. Uncertain dispatch phases remain reserved on nonterminal changes. Decision resumptions are retired when the card is externally finished, removed or reassigned. Reconciliation changes only PM metadata, never native board fields.

Structured `signal` and explicit `handoff` remain participant-scoped. Waits, blockers, `decision_needed`, next steps, declared stalls, missed handoffs and workflow releases prompt the lead to read `report`. Notifications run only in hours, including while dispatch is paused; worker activity does not suppress a stop notification. An outstanding PM lead turn defers delivery. Unrelated activity does not veto management prompts or recommendations. Notification intent and job IDs are persisted before submission, and accepted stops are checkpointed; lost receipts reconcile by job ID. Multiple pending stops can be coalesced into one report prompt. Failed/interrupted lead turns retain the existing single recovery attempt policy. No notification is proof the lead acted. If an approved card stays eligible without dispatch, advisory dispatch reminders back off from one minute to one hour. A same-room busy rejection followed by availability can trigger an earlier retry. Only lead prompts retry, never ambiguous worker sends.

Operator Decisions retain exact provider identity, answer, provenance, retry key, durable parking and private-answer handling. No workflow decision is opened for Review or Done. Task pins still refresh from Core at shared-context resolution. PM does not inject project instructions, skill selections, standing-rule overrides or authority into Mod context; independent operator-confirmed Core associations own that behavior.

## Verification boundary

See the README for automated checks. Browser and child-host fixtures are not live execution. Native updates protect one task snapshot, not an atomic multi-card dependency transaction. The minute scheduler reconciles external changes; no task-change subscription is assumed. Group work orders still lack a caller-selected native replay key, so an ambiguous send needs deliberate reconciliation. Already captured agent turns keep their context snapshot.

### Operator reset and working days

`POST /operator` with `action: resetProject`, the expected `revision` and `input.projectId` requires the trusted Core `auth.projectContextReset` marker. A successful response returns the saved revision. Only the selected PM configuration is removed. PM retains historical events separately from active work so they cannot authorize work or trigger notifications. Legacy card answers remain available to a covering queue or a reconfigured project; native fields still take precedence. Active orders, approvals, decisions, PM pins and queue history are archived without board writes. New decisions after reconfiguration use a distinct idempotency namespace. Core revokes the corresponding operator direction on success.

Outside working hours, including `hours.days: []`, management, decision refresh, monitoring, lead notifications and agent operations are dormant. Pause, queue and settings remain intact. Operators can still inspect and edit settings and stage work. The static `guide` reads no project data.
