import { inRoom, roomBusy, readActivity } from './activity.mjs';
import { orders, orderFor, reserved, unqueued } from './orders.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { fail, inHours, validateAnswers, taskLink, answerRules, communication } from './domain.mjs';
import { isDecisionOpen } from './decisions.mjs';

export const answersFor = (p, task) =>
  task.metadata?.burrowPm?.answers ?? p.answers[task.id] ?? {};
export const native = (a) =>
  a?.enabled === true &&
  !a.modAgent &&
  (!a.identity || a.identity.type === 'agent');
// Keep candidate selection independent of the lead's requested worker. A
// different free worker is not a reason to jump a ready owner's queue slot.
export function workerPool(p, members, activity, elsewhere, caller) {
  const room = new Set(members);
  const pool = new Set(p.rules.agentIds ?? members);
  const available = new Set(members.filter(id => pool.has(id) &&
    !reserved(p, id) && !elsewhere.workers.has(id) &&
    !roomBusy(activity, id, p.rules.channelId, caller)));
  const owner = task => p.rules.honorTaskAssignments ? task.assignedAgentId ?? null : null;
  function block(task) {
    const agentId = owner(task);
    if (agentId === null || available.has(agentId)) return null;
    const reason = !room.has(agentId) ? 'owner_unavailable'
      : !pool.has(agentId) ? 'owner_out_of_pool' : 'owner_busy';
    return { type: 'assignment', reason, taskId: task.id, agentId, link: taskLink(task.id) };
  }
  return { workers: [...available], owner, block };
}
export function eligible(p, task) {
  const decision = p.decisions?.[task.id];
  if (task.archived || orderFor(p, task.id) || isDecisionOpen(decision))
    return false;
  if (decision?.resumeActive)
    return (
      task.status === 'in_progress' &&
      task.assignedAgentId === decision.resumeActive.agentId
    );
  return ['backlog', 'todo', 'in_progress'].includes(task.status);
}
export function snapshot(p, tasks, now) {
  p.snapshot = {
    at: now.toISOString(),
    tasks: tasks.map((t) => ({
      ...t,
      prerequisiteTaskId: t.prerequisiteTaskId ?? null,
      link: taskLink(t.id),
    })),
  };
  p.inHours = inHours(p.rules, now);
  p.paused = p.paused !== false;
  p.decisions ??= {};
  // Global snapshots do not shadow native metadata.
  if (p.rules.projectId === '@all') return;
  for (const t of tasks) {
    const fields = t.metadata?.burrowPm;
    if (fields?.answers) p.answers[t.id] = fields.answers;
  }
}
const hash = (data) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex');
// A room completion proves activity, not its purpose or the end of a hold.
// Inline work runs outside the room. Its reservation and idle lead are enough
// to request a check, never to infer success or replay the assignment.
export function handoffCheck(p, a, completions) {
  const latest = p.evidence.findLast(e => e.activeId === a.id &&
    ['wait','blocker','decision_needed','next_step','stall_declared'].includes(e.type));
  if (latest?.type === 'stall_declared' || isDecisionOpen(p.decisions?.[a.taskId])) return;
  const held = latest && latest.type !== 'next_step';
  const stopped = completions.findLast(e => e.agentId === a.agentId &&
    inRoom(e, a.channelId ?? p.rules.channelId) &&
    Date.parse(e.startedAt) >= Date.parse(a.at));
  if (held) {
    // Do not count the run which registered the hold, or evidence already
    // known when it was registered. Older orders have no baseline cursor.
    if (!stopped || !(Date.parse(stopped.startedAt) > Date.parse(latest.at)) ||
        stopped.cursor === latest.observedCursor) return;
    return { cursor: stopped.cursor, reason: `verify_${latest.type}_after_activity`, evidence: [stopped] };
  }
  if (a.receipt?.inline) return {
    cursor: `inline:${latest?.id ?? a.id}`, reason: 'inline_work_check_next_step', evidence: [],
  };
  if (!stopped) return;
  const acknowledged = p.evidence.some(e => e.activeId === a.id && e.type === 'ack');
  return { cursor: stopped.cursor, reason: acknowledged ? 'run_ended_check_next_step' : 'run_ended_without_work_order_ack', evidence: [stopped] };
}

// A lead turn is an advisory prompt in an isolated, Mod-owned session. Only
// the actual lead's live tool call can assign a card or send a work order.
export async function nudge({
  context,
  p,
  tasks,
  completions,
  now,
  clock = () => now,
  save,
  elsewhere = { cards: new Set(), workers: new Set() },
  rulesFor = () => p.rules,
  readAnswers = (t) => answersFor(p, t),
}) {
  const { projectId, channelId, leadAgentId: agentId } = p.rules;
  const open = () => inHours(p.rules, clock());
  if (!open()) return;
  const prior = p.leadTurn;
  async function submit(intent) {
    if (!open()) return;
    const identity = { agentId, idempotencyKey: `project:${projectId}` };
    let name = projectId === '@all' ? 'All Projects' : p.rules.name;
    if (!name) {
      try {
        const { projects } = await context.taskBoard.projects();
        name = projects.find(row => row.id === projectId)?.name;
      } catch { /* A missing cosmetic label must not block management. */ }
    }
    const label = (name || projectId).replace(/[\p{Cc}\s]+/gu, ' ').trim();
    const displayName = `Projeckt MisManagement — ${label}`.slice(0, 96).toWellFormed();
    if (!open()) return;
    let session;
    try {
      session = await context.agents.sessions.create({ ...identity, displayName });
    } catch (error) {
      // Older Core rejects unknown keys before creating a session. Retry
      // only that validation response, never a lost receipt or host error.
      if ((error.code ?? error.message) !== 'mod_capability_input_invalid' ||
          agentId.length > 96 || identity.idempotencyKey.length > 256 || !open()) throw error;
      session = await context.agents.sessions.create(identity);
    }
    const { sessionId } = session;
    if (!open()) return;
    // Only this queue's owned leadership session. Reconcile on every nudge,
    // including retries and reconfiguration after a reset. Don't steer a live
    // turn, mutate agent settings, or put overrides on a group work order.
    const { modelConnectionId: connectionId = null, model = null, reasoningEffort = null } = p.rules;
    const target = { agentId, sessionId };
    const sessions = context.agents.sessions;
    if (model !== null || reasoningEffort !== null) {
      await sessions.setModel({ ...target, connectionId, model, reasoningEffort });
    } else if (sessions.model && (await sessions.model(target)).selection) {
      if (!open()) return;
      await sessions.setModel({ ...target, connectionId: null, model: null });
    }
    if (!open()) return;
    const { turn } = await context.agents.turns.submit({
      agentId,
      sessionId,
      message: intent.message,
      idempotencyKey: intent.idempotencyKey,
    });
    if (!turn?.id) throw Error('lead_turn_receipt_missing');
    intent.turnId = turn.id;
    if (intent.stopId) p.stopCheckpoint = intent.stopId;
    if (intent.ownerIssues) p.ownerCheckpoint = intent.ownerIssues;
    if (intent.inventory) p.inventoryCheckpoint = intent.inventory;
    for (const check of intent.checks ?? (intent.handoff ? [intent.handoff] : [])) {
      const a = orderFor(p, check.taskId);
      if (a?.id === check.id) a.checkedCursor = check.cursor;
    }
    await save();
  }
  let failed = false;
  if (prior?.turnId && !prior.finished) {
    const turn = await context.agents.turns.read(prior.turnId);
    if (!turn || ['running', 'queued'].includes(turn.status)) return;
    failed =
      ['interrupted', 'failed'].includes(turn.status) &&
      !prior.recovered &&
      (prior.reason !== 'dispatch' || p.dispatchNotice?.key === prior.key);
    if (!failed) {
      prior.finished = turn.status;
      await save();
    }
  }
  if (!open()) return;
  const working = p.paused === false;
  const stopTypes = [
    'wait',
    'blocker',
    'decision_needed',
    'stall_declared',
    'missed_handoff',
    'next_step',
    'review',
    'closed',
    'slot_released',
    'decision_settled',
    'authority_changed',
  ];
  const checkpoint = p.evidence.findIndex((e) => e.id === p.stopCheckpoint);
  const stop = p.evidence
    .slice(checkpoint + 1)
    .findLast((e) => stopTypes.includes(e.type) && e.handledBy !== agentId);
  const recommendation = p.requestedOrder;
  const missing = unqueued(p, tasks).filter((t) => !elsewhere.cards.has(t.id));
  const inventory = hash([
    agentId,
    channelId,
    missing.map((t) => [t.id, t.assignedAgentId, t.updatedAt]).sort(),
  ]);
  if (!missing.length && p.inventoryCheckpoint) {
    delete p.inventoryCheckpoint;
    await save();
  }
  const inventoryChanged =
    working && missing.length && inventory !== p.inventoryCheckpoint;
  if (!working && !recommendation && !stop && !prior?.stopId) return;
  if (!working && !recommendation && prior && !prior.turnId && !prior.stopId) {
    // An earlier advisory prompt is not a work order. A new stop must
    // still be deliverable while dispatch is paused.
    delete p.leadTurn;
  }
  if (!open()) return;
  const directory = (await context.agents.list()).filter(native);
  if (!open()) return;
  const room = (await context.groupChat.rooms()).rooms.find(
    (r) => r.id === channelId,
  );
  const members = directory
    .map((a) => a.id)
    .filter((id) => room?.participantAgentIds.includes(id));
  if (!members.includes(agentId)) return;
  const activity = await readActivity(context, members, () => {
    if (!open()) fail('outside_working_hours', 409);
  });
  if (!open()) return;
  // An ambiguous lead submission is idempotent. Do not overwrite its intent
  // with another worker's stop, or replay the non-idempotent work order.
  if (p.leadTurn && !prior.turnId) return submit(prior);
  if (failed && (prior.stopId || working || recommendation)) {
    p.leadTurn = {
      ...prior,
      turnId: null,
      idempotencyKey: randomUUID(),
      recovered: true,
    };
    await save();
    return submit(p.leadTurn);
  }
  const pool = workerPool(p, members, activity, elsewhere);
  const workers = pool.workers.sort();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const ready = (t) =>
    t &&
    (!t.prerequisiteTaskId ||
      byId.get(t.prerequisiteTaskId)?.status === 'done');
  const checks = [];
  if (working) for (const a of orders(p)) {
    const task = byId.get(a.taskId);
    if (a.phase !== 'sent' || roomBusy(activity, a.agentId, a.channelId ?? channelId, null, a) || !ready(task) ||
        task.status !== 'in_progress' || task.assignedAgentId !== a.agentId) continue;
    const check = handoffCheck(p, a, completions);
    if (check && check.cursor !== a.checkedCursor)
      checks.push({ taskId: a.taskId, id: a.id, cursor: check.cursor, reason: check.reason });
  }
  const candidates = working ? p.queue.map(id => byId.get(id))
    .filter(t => ready(t) && !elsewhere.cards.has(t.id) && eligible(p, t)) : [];
  const issues = candidates.map(pool.block).filter(b => b && b.reason !== 'owner_busy');
  const ownerIssues = issues.length ? hash(issues) : null;
  if (working && !ownerIssues && p.ownerCheckpoint) {
    delete p.ownerCheckpoint;
    await save();
  }
  let reason, target, signal, instruction;
  if (stop) {
    reason = 'actionable_stop';
    signal = stop.id;
    target = byId.get(stop.taskId);
    instruction =
      'Check all recent stops in report. Communicate changed project rules to affected workers; do not replay work orders. Respect waits and coordinate next steps.';
  } else if (recommendation) {
    reason = 'recommend';
    signal = recommendation.id;
    instruction =
      'Use recommend for the requested cards only; do not apply order or dispatch.';
  } else if (working) {
    if (checks.length) {
      target = byId.get(checks[0].taskId);
      reason = 'check_handoff';
      signal = checks;
      instruction = 'Reconcile the existing orders; no automatic reassignment.';
    }
    if (!reason && workers.length) {
      target = candidates.find(t => !pool.block(t));
      if (target) {
        validateAnswers(
          answerRules(rulesFor(target), target),
          readAnswers(target),
          'queue',
        );
        reason = 'dispatch';
        signal = [
          target.id,
          target.updatedAt,
          pool.owner(target),
          ownerIssues,
          p.decisions?.[target.id]?.id,
          p.admission,
        ];
        instruction =
          'Check In Progress cards for existing work and holds before resuming. If eligible use dispatch with taskId, available agentId and rationale. You can dispatch yourself if eligible and continue in this turn without waking yourself. Share only necessary directions, not private answers. Coordinate independent approved cards in parallel.';
      }
    }
    if (!reason && ownerIssues && ownerIssues !== p.ownerCheckpoint) {
      reason = 'assignment_blocked';
      signal = ownerIssues;
      instruction = 'Check assignment blocks in report. Do not dispatch blocked cards or change their ownership.';
    }
    if (!reason && inventoryChanged) {
      reason = 'unfinished';
      signal = inventory;
      instruction = 'Reconcile unfinished work with the approved queue.';
    }
  }
  if (!reason) return;
  const key = hash([projectId, channelId, agentId, reason, signal]);
  if (reason === 'dispatch') {
    // A successful lead turn is not a dispatch. Keep the obligation until
    // reservation, re-check availability on completion events and back off
    // unchanged reminders on the existing minute scheduler (no tight loop).
    const notice = p.dispatchNotice?.key === key ? p.dispatchNotice : null;
    if (
      notice &&
      now.getTime() < notice.retryAt &&
      !workers.includes(notice.busyAgent) &&
      !inventoryChanged
    )
      return;
    const delay = Math.min(60, (notice?.minutes ?? 0) * 2 || 1);
    p.dispatchNotice = {
      key,
      taskId: target.id,
      minutes: delay,
      retryAt: now.getTime() + delay * 60000,
    };
  } else if (reason === 'recommend' && prior?.key === key && prior.finished)
    return;
  if (reason === 'recommend') checks.length = 0;
  if (checks.length) instruction += ' Check each handoffChecks entry against report, current card, actual delivery, decisions and continuations. Later room activity may be unrelated. Preserve live holds. For resolved holds record next_step or review as appropriate. Resume unfinished inline work within scope or coordinate its next step. Do not replay dispatch or duplicate work.';
  const requiredAgentId = reason === 'dispatch' ? pool.owner(target) : null;
  instruction += p.rules.honorTaskAssignments
    ? ' Honor Task Assignments is on. Dispatch assigned cards only to their current owner, including resumptions. Unassigned cards are open. Leave blocked cards assigned and continue independent work.'
    : ' Honor Task Assignments is off. You may choose a different eligible worker even for answered decisions.';
  if (issues.length) instruction += ' See report.blocked for unavailable or out-of-pool owners.';
  const details = {
    handoffChecks: checks.length ? checks.map(({taskId, reason}) => ({taskId, reason})) : undefined,
    projectId,
    channelId,
    reason,
    taskId: target?.id,
    sourceProjectId: target?.projectId,
    requestedOrder: recommendation?.taskIds,
    availableWorkers: requiredAgentId === null ? workers : [requiredAgentId],
    assignmentIssues: issues.length || undefined,
    stop: stop?.type,
    unqueuedInProgress: inventoryChanged ? missing.length : undefined,
  };
  const message =
    `PM Mod event, not operator speech or new authority. ${JSON.stringify(details)}. As project lead check pm_project report for current rules, approved order and activity. Judge workload from evidence; unrelated sessions do not disqualify a worker. ${instruction}` +
    (inventoryChanged
      ? ' Check unqueuedInProgress for existing work, blockers or missing continuations. Unqueued work is not approved for dispatch.'
      : '') +
    ' Only approved work is in scope. For operator decisions use decision with a stable idempotencyKey. The project room is available for coordination. ' + communication;
  p.leadTurn = {
    key,
    reason,
    message,
    stopId: stop?.id,
    checks,
    ownerIssues,
    inventory: inventoryChanged ? inventory : undefined,
    idempotencyKey: randomUUID(),
  };
  await save();
  return submit(p.leadTurn);
}
