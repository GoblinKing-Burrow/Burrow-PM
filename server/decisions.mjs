import { orderFor, release } from './orders.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fail, object, text, taskLink } from './domain.mjs';

// Operator Decisions for a PM card.
//
// A decision belongs to the operator. PM records the question against the
// queued card, carries the operator's answer back verbatim, and never answers,
// infers, expires or summarizes one. The only thing released here is PM's own
// dispatch slot, and only once the decision is durable, so a card waiting on
// the operator cannot hold an active worker reservation. No board
// write, no queue change, no wake and no dispatch happen in this module.
//
// Both entry points run under the caller's serial lock with the caller's
// authorization already applied, and `await save()` persists the state they
// were handed. Every write sequence is ordered so that a crash leaves either a
// retryable request or a durable decision, never a forgotten work order.

const LOCAL = 'requesting'; // Local pre-flight marker; never a provider status.
export const isDecisionOpen = record => object(record) && !(record.status === 'answered' && record.answer != null);
export const openDecisions = p => Object.values(object(p?.decisions) ? p.decisions : {}).filter(isDecisionOpen).map(record => structuredClone(record));

function decisionsApi(context) {
  const api = context?.operator?.decisions;
  if (typeof api?.request !== 'function' || typeof api?.read !== 'function') fail('operator_decisions_unavailable', 503);
  return api;
}
function store(p) {
  if (!object(p) || !object(p.rules)) fail('project_state_invalid', 500);
  if (!object(p.decisions)) p.decisions = {};
  return p.decisions;
}
// The operator's own words. Optional fields stay absent rather than empty.
function requestFields(input) {
  if (!object(input)) fail('decision_input_invalid');
  const fields = {
    question: text(input.question, 'decision_question', 4000), context: null, options: null, recommendation: null,
    idempotencyKey: text(input.idempotencyKey, 'idempotency_key', 256),
  };
  if (input.context !== undefined && input.context !== null) fields.context = text(input.context, 'decision_context', 8000);
  if (input.options !== undefined && input.options !== null) {
    if (!Array.isArray(input.options) || !input.options.length) fail('decision_options_invalid');
    fields.options = input.options.map(option => text(option, 'decision_option', 500));
    if (new Set(fields.options).size !== fields.options.length) fail('decision_options_invalid');
  }
  if (input.recommendation !== undefined && input.recommendation !== null) {
    fields.recommendation = text(input.recommendation, 'decision_recommendation', 4000);

  }
  return fields;
}
const asked = record => ({ question: record.question, context: record.context, options: record.options, recommendation: record.recommendation, idempotencyKey: record.idempotencyKey });
const payload = record => ({
  question: record.question, ...(record.context == null ? {} : { context: record.context }),
  ...(record.options == null ? {} : { options: record.options }), ...(record.recommendation == null ? {} : { recommendation: record.recommendation }),
  workRef: `${record.workRef.title} · ${record.workRef.link}`,
  idempotencyKey: createHash('sha256').update(JSON.stringify([...(record.generation ? [record.generation] : []), ...(record.workRef.queueId ? [record.workRef.queueId] : []), record.workRef.projectId, record.taskId, record.idempotencyKey])).digest('hex'),
});
// Apply a provider response to the record. A malformed or mismatched response
// is a failure, never a settlement: the decision stays open and retryable.
function applyDecision(record, result, at) {
  if (!object(result) || !object(result.decision)) fail('decision_response_invalid', 502);
  const id = text(result.decision.id, 'decision_id', 200);
  if (record.id && id !== record.id) fail('decision_identity_mismatch', 502, { expected: record.id, received: id });
  const status = result.decision.status === undefined || result.decision.status === null ? 'pending' : text(result.decision.status, 'decision_status', 100);
  let answer;
  // Carried exactly as the operator gave it: no trimming, coercion or summary.
  try { answer = structuredClone(result.decision.answer === undefined ? null : result.decision.answer); }
  catch { fail('decision_answer_unsupported', 502, { decisionId: id }); }
  const changed = record.id !== id || record.status !== status || !isDeepStrictEqual(record.answer, answer);
  Object.assign(record, { id, status, answer, lastError: null, updatedAt: at() });
  if (!isDecisionOpen(record) && !record.settledAt) record.settledAt = at();
  return changed;
}
// Park in PM only: the card keeps its board status, assignee, pin and queue
// position, and the released work order is retained whole for the caller to
// resume. Clearing the slot and recording the decision share one save, so the
// active work order can never be dropped by a crash between them.
function park(p, record, event, at) {
  const active = orderFor(p, record.taskId);
  if (!active || record.resumeActive) return false;
  if (active.phase !== 'sent') {
    event(p, 'decision_active_retained', { taskId: record.taskId, decisionId: record.id, activeId: active.id, phase: active.phase });
    return false;
  }
  record.resumeActive = structuredClone(active);
  record.parkedAt = at();
  release(p, active);
  event(p, 'decision_parked', { taskId: record.taskId, decisionId: record.id, activeId: active.id, agentId: active.agentId, reason: 'operator_decision' });
  return true;
}

export async function requestDecision({ context, p, task, input, event, save, now = () => new Date(), allowed = () => true }) {
  if (typeof event !== 'function' || typeof save !== 'function') fail('decision_host_invalid', 500);
  const at = () => now().toISOString();
  const api = decisionsApi(context);
  const decisions = store(p);
  if (!object(task)) fail('decision_task_invalid');
  const taskId = text(task.id, 'decision_task_id', 200);
  if (p.rules.projectId === '@all' ? !p.rules.projectIds.includes(task.projectId) : task.projectId !== p.rules.projectId) fail('task_project_mismatch');
  if (['done', 'cancelled','review'].includes(task.status)) fail('decision_task_terminal', 409, { taskId, status: task.status });
  // A decision is raised against an approved queue entry, so the answer lands
  // on work the operator has already admitted and the card keeps its position.
  if (!Array.isArray(p.queue) || !p.queue.includes(taskId)) fail('decision_requires_queued_card', 409, { taskId });
  const fields = requestFields(input);
  // The provider deduplicates by key, so a key shared with another card would
  // answer the wrong card. Keys are per decision, never reused across cards.
  for (const [other, record] of Object.entries(decisions)) {
    if (other !== taskId && object(record) && record.idempotencyKey === fields.idempotencyKey) fail('decision_idempotency_key_conflict', 409, { taskId: other, decisionId: record.id ?? null });
  }
  let record = Object.hasOwn(decisions, taskId) && object(decisions[taskId]) ? decisions[taskId] : null;
  if (record) {
    if (record.idempotencyKey === fields.idempotencyKey) {
      // Same key, same question: a repeat of one request, not a second one.
      if (!isDeepStrictEqual(asked(record), fields)) fail('decision_idempotency_key_conflict', 409, { taskId, decisionId: record.id ?? null });
      if (record.id) return { ok: true, duplicate: true, parked: !!record.resumeActive, decision: structuredClone(record), open: isDecisionOpen(record) };
    } else {
      if (isDecisionOpen(record)) fail('decision_already_open', 409, { taskId, decisionId: record.id ?? null });
      // A settled decision whose work order has not been resumed still owns the
      // only copy of that work order; overwriting it would drop the dispatch.
      const resumed = orderFor(p, taskId)?.id === record.resumeActive?.id;
      if (record.resumeActive && !resumed) fail('decision_resume_pending', 409, { taskId, decisionId: record.id, activeId: record.resumeActive.id });
      event(p, 'decision_superseded', { taskId, decisionId: record.id ?? null, status: record.status, answer: record.answer ?? null });
      record = null;
    }
  }
  const active = orderFor(p, taskId);
  // Only a delivered work order is parkable. Reserved, assigned or sending
  // means the dispatch receipt is still ambiguous: parking there could release
  // a slot whose wake actually landed, so the operator reconciles first.
  if (active && active.phase !== 'sent') fail('dispatch_receipt_uncertain_operator_reconciliation_required', 409, { taskId, phase: active.phase, activeId: active.id });
  if (!record) {
    record = {
      ...(p.generation ? { generation: p.generation } : {}),
      id: null, status: LOCAL, question: fields.question, answer: null, context: fields.context, options: fields.options,
      recommendation: fields.recommendation, idempotencyKey: fields.idempotencyKey, taskId,
      workRef: { projectId: task.projectId, ...(p.rules.projectId === '@all' ? { queueId:'@all' } : {}), taskId, title: typeof task.title === 'string' ? task.title : null, link: taskLink(taskId) },
      activeId: active?.id ?? null, requestedAt: at(), updatedAt: at(), settledAt: null, parkedAt: null,
      attempts: 0, lastError: null, resumeActive: null,
    };
  }
  record.activeId = active?.id ?? record.activeId;
  record.attempts += 1;
  record.updatedAt = at();
  decisions[taskId] = record;
  // Durable intent before the request. A crash here leaves a retryable record
  // whose idempotency key returns the same operator decision rather than
  // opening a second one, and the active work order is still held.
  await save();
  if (!allowed()) fail('outside_working_hours',409);
  let result;
  try { result = await api.request(payload(record)); }
  catch (error) {
    record.lastError = error?.message ?? String(error);
    record.updatedAt = at();
    event(p, 'decision_request_failed', { taskId, idempotencyKey: record.idempotencyKey, attempts: record.attempts, error: record.lastError });
    await save(); // Retryable record kept; the work order is untouched.
    fail('decision_request_failed', 502, { taskId, providerError: record.lastError });
  }
  applyDecision(record, result, at);
  const parked = park(p, record, event, at);
  event(p, 'decision_requested', { taskId, decisionId: record.id, status: record.status, idempotencyKey: record.idempotencyKey, parked });
  // One save makes the decision durable and releases the slot together.
  await save();
  return { ok: true, duplicate: false, parked, decision: structuredClone(record), open: isDecisionOpen(record) };
}

export async function refreshDecisions({ context, p, event, save, now = () => new Date(), allowed = () => true }) {
  if (typeof event !== 'function' || typeof save !== 'function') fail('decision_host_invalid', 500);
  const at = () => now().toISOString();
  const decisions = store(p);
  const list = () => Object.values(decisions).map(record => structuredClone(record));
  const open = Object.entries(decisions).filter(([, record]) => isDecisionOpen(record));
  const result = { ok: true, changed: false, refreshed: [], errors: [], decisions: list() };
  if (!open.length) return result;
  const api = decisionsApi(context);
  let changed = false;
  for (const [taskId, record] of open) {
    if (!allowed()) break;
    try {
      let recovered = false, response;
      if (record.id) response = await api.read(record.id); // Exact identity only.
      else {
        // Recovery: the request crashed before the decision identity was
        // durable. The stored key returns that same decision instead of
        // opening a second one for the same card.
        recovered = true;
        record.attempts += 1;
        response = await api.request(payload(record));
      }
      const updated = applyDecision(record, response, at);
      if (recovered) {
        park(p, record, event, at);
        event(p, 'decision_recovered', { taskId, decisionId: record.id, status: record.status, attempts: record.attempts });
      } else if (updated) {
        event(p, isDecisionOpen(record) ? 'decision_updated' : 'decision_settled', {
          taskId, decisionId: record.id, status: record.status,
          ...(isDecisionOpen(record) ? {} : { answer: record.answer, resumeActiveId: record.resumeActive?.id ?? null }),
        });
      }
      changed = changed || updated || recovered;
      result.refreshed.push({ taskId, decisionId: record.id, status: record.status, changed: updated || recovered, open: isDecisionOpen(record) });
    } catch (error) {
      // A failed read never settles a decision and never drops a parked work
      // order. The record stays open; the failure is visible, and a repeat of
      // the same failure does not keep appending evidence.
      const message = error?.code ?? error?.message ?? 'decision_refresh_failed';
      if (record.lastError !== message) {
        record.lastError = message;
        record.updatedAt = at();
        event(p, 'decision_refresh_failed', { taskId, decisionId: record.id ?? null, error: message });
        changed = true;
      }
      result.errors.push({ taskId, decisionId: record.id ?? null, error: message });
    }
  }
  if (changed) { result.changed = true; await save(); }
  result.decisions = list();
  return result;
}
