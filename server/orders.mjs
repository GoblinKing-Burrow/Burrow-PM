// v1 stores one reservation in active. Keep that field as a compatibility
// projection; all admission, release and reconciliation use the collection.
export const orders = (p) => p.activeOrders ?? (p.active ? [p.active] : []);
export const orderFor = (p, taskId) =>
  orders(p).find((a) => a.taskId === taskId);
export const reserved = (p, agentId) =>
  orders(p).some((a) => a.agentId === agentId);
export function setOrders(p, entries) {
  p.activeOrders = entries;
  p.active = entries[0] ?? null;
}
export function release(p, order) {
  if (!p.activeOrders) {
    p.active = null;
    return;
  }
  setOrders(
    p,
    orders(p).filter((a) => a.id !== order.id),
  );
}
export function unqueued(p, tasks) {
  const tracked = new Set([...p.queue, ...orders(p).map((a) => a.taskId)]);
  return tasks.filter(
    (t) => t.status === 'in_progress' && !t.archived && !tracked.has(t.id),
  );
}
