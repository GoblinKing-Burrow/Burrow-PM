import { fail, ids, inHours } from './domain.mjs';
import { orders } from './orders.mjs';
import { isDecisionOpen } from './decisions.mjs';

// A queue key, never a Core project. Freeze the operator's project membership
// rather than extending a delegation silently to projects created later.
export const ALL = '@all';
export const combined = (p) => p.rules.projectId === ALL;
export const includesProject = (p, id) =>
  combined(p) ? p.rules.projectIds.includes(id) : p.rules.projectId === id;

export async function membership(context, input) {
  const { projects, hasMore } = await context.taskBoard.projects();
  if (!Array.isArray(projects) || hasMore) fail('options_incomplete', 502);
  const current = ids(projects.map((row) => row.id)).sort();
  const submitted = [...ids(input.projectIds)].sort();
  if (
    !current.length ||
    current.includes(ALL) ||
    current.length !== submitted.length ||
    current.some((id, i) => id !== submitted[i])
  )
    fail('projects_changed_refresh_settings', 409);
  return current;
}

export async function inventory(core, p, agentId) {
  if (!combined(p)) return core.tasks(p.rules.projectId, agentId);
  // Core paginates by globally unique card ID when projectId is omitted.
  const members = new Set(p.rules.projectIds);
  return (await core.tasks(undefined, agentId)).filter((t) =>
    members.has(t.projectId),
  );
}

export function cardRules(state, p, task, at) {
  const local = state.projects[task.projectId]?.rules;
  return combined(p) && local && inHours(local, at) ? local : p.rules;
}

// Different management scopes can coexist. The same card may never be
// admitted twice, including while a decision holds its continuation.
export function elsewhere(state, p, at) {
  const cards = new Set(),
    workers = new Set();
  for (const other of Object.values(state.projects)) {
    if (other === p || (!combined(p) && !combined(other))) continue;
    if (!inHours(other.rules, at)) continue;
    // A queue may have been approved while the other was dormant. Never
    // let an overlapping draft/order strand an already dispatched worker.
    for (const id of other.queue) if (!orders(p).some(a => a.taskId === id) && !p.decisions?.[id]?.resumeActive) cards.add(id);
    for (const [id, d] of Object.entries(other.decisions ?? {})) {
      if (d.resumeActive || isDecisionOpen(d)) cards.add(id);
    }
    for (const a of orders(other)) {
      cards.add(a.taskId);
      workers.add(a.agentId);
    }
  }
  return { cards, workers };
}
