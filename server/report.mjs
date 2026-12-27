import { fail } from './domain.mjs';

// Leave room for the native tool envelope and encoding. Never let old board
// descriptions or copied wake receipts push live work off the first page.
const budget = 60000;
const size = (value) => Buffer.byteLength(JSON.stringify(value));
const order = (a) =>
  a && {
    id: a.id,
    taskId: a.taskId,
    projectId: a.projectId,
    agentId: a.agentId,
    phase: a.phase,
    at: a.at,
    channelId: a.channelId,
    resumedFrom: a.resumedFrom,
    ...(a.receipt?.inline ? { inline: true } : {}),
    runs: a.receipt?.runs?.map(({ agentId, runId }) => ({ agentId, runId })),
  };
export const sections = [
  'tasks',
  'evidence',
  'decisions',
  'blocked',
  'concerns',
  'activeOrders',
  'queue',
  'draft',
  'unqueuedInProgress',
  'pending',
  'stalled',
  'needsOperatorDecision',
  'eligibleAgents',
  'rules',
  'runtimeActivity',
  'room',
  'requestedOrder',
  'approvedDecisions',
];
function page(report, section, offset) {
  if (
    !sections.includes(section) ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    fail('report_page_invalid');
  const value = report[section];
  const rows =
    section === 'decisions'
      ? Object.values(value ?? {})
      : Array.isArray(value)
        ? value
        : [value ?? null];
  // Include page metadata, even at the largest numeric cursor widths.
  let bytes = size({ ok: true, observedAt: report.observedAt, section, offset, items: [], total: rows.length, nextOffset: Number.MAX_SAFE_INTEGER });
  const items = [];
  for (let i = offset; i < rows.length; i++) {
    const row = rows[i];
    bytes += size(row) + 1;
    if (bytes > budget) {
      if (!items.length)
        return {
          ok: false,
          error: 'report_item_too_large',
          section,
          offset,
          taskId: row?.taskId ?? row?.id,
          nextOffset: i + 1 < rows.length ? i + 1 : null,
        };
      break;
    }
    items.push(row);
  }
  const end = offset + items.length;
  return {
    ok: true,
    observedAt: report.observedAt,
    section,
    offset,
    items,
    total: rows.length,
    nextOffset: end < rows.length ? end : null,
  };
}
export function toolResult(input, result) {
  if (result.project) {
    const p = result.project;
    // A write receipt is not a fresh project report.
    return {
      ...result,
      project: {
        active: order(p.active),
        activeOrders: p.activeOrders.map(order),
        queue: p.queue,
        latest: p.evidence.at(-1)?.type,
        recommendation: p.recommendation,
      },
    };
  }
  if (!['report', 'sync'].includes(input.operation)) return result;
  const r = result;
  if (input.section) return page(r, input.section, input.offset ?? 0);
  if (input.taskId) {
    const id = input.taskId;
    const task = r.tasks.find((t) => t.id === id);
    if (!task) fail('task_not_found', 404);
    const detail = {
      ok: true,
      observedAt: r.observedAt,
      queued: r.queue.includes(id),
      honorTaskAssignments: r.rules?.honorTaskAssignments === true,
      assignmentBlock: r.blocked?.find(b => b.type === 'assignment' && b.taskId === id) ?? null,
      active: order(r.activeOrders.find((a) => a.taskId === id)),
      decision: r.decisions[id] ?? null,
      task,
    };
    if (size(detail) > budget) {
      delete detail.task;
      detail.taskOmitted = 'Read the native Task Board card for full details.';
      if (size(detail) > budget)
        return { ok: false, error: "report_item_too_large", taskId: id };
    }
    return detail;
  }
  if (size(r) <= budget) return r;
  const summary = {
    ok: true,
    observedAt: r.observedAt,
    paused: r.paused,
    inHours: r.inHours,
    compact: true,
    honorTaskAssignments: r.rules?.honorTaskAssignments === true,
    detail:
      'Use report with taskId for card and exact decision, or section and offset for live pages.',
    sections,
    counts: {
      tasks: r.tasks.length,
      landed: r.landed.length,
      pending: r.pending.length,
      active: r.activeOrders.length,
    },
    omitted: [],
  };
  const tasks = r.tasks
    .filter((t) => !t.archived && !['done', 'cancelled'].includes(t.status))
    .map(({ id, title, status, assignedAgentId, prerequisiteTaskId, projectId }) => ({
      projectId,
      id,
      title,
      status,
      assignedAgentId,
      prerequisiteTaskId,
    }));
  const fields = {
    leadBrief: r.leadBrief,
    queue: r.queue,
    activeOrders: r.activeOrders.map(order),
    eligibleAgents: r.eligibleAgents,
    unqueuedInProgress: r.unqueuedInProgress,
    draft: r.draft,
    requestedOrder: r.requestedOrder,
    pending: r.pending.map((d) => d.taskId),
    decisions: Object.fromEntries(
      Object.entries(r.decisions).map(([id, d]) => [
        id,
        { id: d.id, status: d.status, resumeActive: order(d.resumeActive) },
      ]),
    ),
    concerns: r.concerns,
    blocked: r.blocked,
    stalled: r.stalled,
    needsOperatorDecision: r.needsOperatorDecision,
    rules: r.rules,
    tasks,
    evidence: r.evidence
      .slice(-10)
      .map(({ type, taskId, agentId, at, changed, taskIds }) => ({
        type,
        taskId,
        agentId,
        at,
        changed,
        taskIds,
      })),
    runtimeActivity: r.runtimeActivity,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (size(summary) + size(value) + 512 > budget) summary.omitted.push(key);
    else summary[key] = value;
  }
  return summary;
}
