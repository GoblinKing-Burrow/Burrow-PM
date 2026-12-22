import { createHash } from 'node:crypto';

// Core group-session-id.mjs: generation zero uses the literal room ID;
// rotated sessions use the room digest and a generation UUID. Completions
// and transport-pending activity may not have the live groupChannelId.
export function inRoom(run, channelId) {
  if (!channelId) return false;
  if (run.groupChannelId) return run.groupChannelId === channelId;
  if (run.sessionId === `group-${channelId}`) return true;
  const rotated = /^group-([0-9a-f]{64})-[0-9a-f-]{36}$/.exec(run.sessionId);
  return !!rotated && rotated[1] === createHash('sha256').update(channelId).digest('hex');
}

export function roomBusy(runs, agentId, channelId, caller, order) {
  return runs.some(run => run.agentId === agentId &&
    !(caller?.agentId === agentId && caller.runId && caller.runId === run.runId) &&
    (inRoom(run, channelId) || (run.runId && order?.receipt?.inline && run.runId === order.receipt.runId)));
}
