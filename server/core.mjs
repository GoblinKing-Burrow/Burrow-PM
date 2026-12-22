import { coreTask, fail, object } from './domain.mjs';
// readPinTask omits metadata. Use one regular card read for both pin sources
// so an explicit metadata unpin cannot be lost to a second, older snapshot.
export function pinBoard(context) {
  const available = typeof context.taskBoard?.read === 'function';
  return {
    available,
    async task(projectId, taskId, options) {
      if (!available) fail('pin_refresh_unavailable', 503);
      let result;
      try { result = await context.taskBoard.read({ taskId }, options); }
      catch (error) {
        fail('pin_read_failed', 502, { taskId, coreError: error?.message ?? null });
      }
      if (!object(result) || !(result.task === null || object(result.task))) fail('pin_read_invalid', 502, { taskId });
      const { task } = result;
      if (task && (task.id !== taskId || task.projectId !== projectId || typeof task.title !== 'string' || typeof task.status !== 'string')) {
        fail('pin_read_invalid', 502, { taskId });
      }
      return task;
    },
  };
}
export function coreAdapter(context, caller = {}, check = () => {}) {
  const options = { signal: caller.signal };
  async function call(service, method, input) {
    check();
    if (typeof context[service]?.[method] !== 'function') fail('regular_core_capability_required', 503);
    try { return await context[service][method](input, options); }
    catch (error) { fail('core_request_failed', 502, { coreError: error?.message ?? null }); }
  }
  const snapshots = new WeakMap();
  function task(result) {
    if (!object(result?.task)) fail('core_request_failed', 502);
    const projected = coreTask(result.task);
    snapshots.set(projected, structuredClone(result.task));
    return projected;
  }
  return {
    task: async taskId => task(await call('taskBoard', 'read', { taskId })),
    tasks: async (projectId, assignedAgentId) => {
      const tasks = [];
      let cursor = null;
      do {
        const page = await call('taskBoard','tasks',{...(projectId === undefined ? {} : {projectId}),cursor,...(assignedAgentId ? {assignedAgentId} : {})});
        if (!Array.isArray(page?.tasks) || (page.nextCursor != null && (typeof page.nextCursor !== 'string' || !page.nextCursor || (cursor && cursor >= page.nextCursor)))) fail('tasks_response_invalid',502);
        tasks.push(...page.tasks.map(coreTask));
        cursor = page.nextCursor;
      } while (cursor);
      return tasks;
    },
    patch: async (projected, patch) => {
      const expectedTask = snapshots.get(projected);
      if (!expectedTask) fail('task_snapshot_required', 409);
      return task(await call('taskBoard', 'update', { taskId: expectedTask.id, patch, expectedTask }));
    },
    async channel(roomId, before) {
      // A busy room can exceed the native response budget even on a valid page.
      for (let limit = 50; ; limit = Math.floor(limit / 2)) {
        try {
          return await call('groupChat', 'read', { roomId, limit, ...(before == null ? {} : { before }) });
        } catch (error) {
          if (limit === 1 || error.details?.coreError !== 'mod_capability_result_too_large') throw error;
        }
      }
    },
    wake: async (roomId, agentId, message, binding) => {
      const result = await call('groupChat', 'send', { roomId, agentIds: [agentId], message, ...binding });
      if (result?.ok !== true || !result.runs?.some(run => run.agentId === agentId)) fail('wake_receipt_missing', 502);
      return result;
    },
  };
}

export async function coreOptions(context) {
  if (!context.taskBoard?.projects || !context.groupChat?.rooms || !context.agents?.list) fail('options_unavailable', 503);
  const [projects, agents, rooms] = await Promise.all([context.taskBoard.projects(), context.agents.list({ includeHidden: true }), context.groupChat.rooms()]);
  if (!Array.isArray(projects?.projects) || !Array.isArray(agents) || !Array.isArray(rooms?.rooms)
      || projects.hasMore === true || rooms.hasMore === true) fail('options_incomplete', 502);
  const entries = rows => {
    const seen = new Set();
    return rows.map(row => {
      if (!object(row) || typeof row.id !== 'string' || !row.id.trim() || seen.has(row.id)) fail('options_invalid', 502);
      seen.add(row.id);
      return { id: row.id, label: typeof row.name === 'string' && row.name.trim() ? row.name : row.id };
    });
  };
  // Catalog outages must not take down the project, worker and room pickers.
  const models = await leadershipModels(context).catch(() => []);
  return { models, projects: entries(projects.projects).map((project, index) => {
    const skillIds = projects.projects[index].skillIds ?? [];
    if (!Array.isArray(skillIds) || skillIds.some(id => typeof id !== 'string' || !id.trim())) fail('options_invalid', 502);
    return { ...project, skillIds };
  }), agents: entries(agents.filter(a => a.enabled !== false && !a.modAgent && (!a.identity || a.identity.type === 'agent'))), rooms: entries(rooms.rooms).map((room, index) => {
    const participants = rooms.rooms[index].participantAgentIds;
    if (!Array.isArray(participants) || participants.some(id => typeof id !== 'string')) fail('options_invalid', 502);
    return { ...room, participantAgentIds: participants };
  }) };
}

// Older hosts ignore the conversational filter. Only advertise a selection
// when Core returned the filtered contract (including a boolean pool marker).
async function leadershipModels(context) {
  const catalog = await context.models?.list?.({ conversational: true });
  if (!Array.isArray(catalog)) return [];
  const rows = catalog.filter(row => typeof row?.pool === 'boolean').map(row => ({
    connectionId: row.connectionId, connectionLabel: row.provider || row.connectionId,
    pool: row.pool, model: row.model, label: row.label || row.model,
    reasoningEfforts: row.reasoningEfforts ?? [],
  }));
  const labels = new Set(), duplicates = new Set();
  for (const row of rows) {
    const key = JSON.stringify([row.connectionLabel, row.pool, row.label]);
    if (labels.has(key)) duplicates.add(key);
    labels.add(key);
  }
  for (const row of rows) {
    if (duplicates.has(JSON.stringify([row.connectionLabel, row.pool, row.label]))) {
      row.connectionLabel += ` (${row.connectionId})`;
      row.label = row.model;
    }
  }
  return rows;
}

export async function leadershipSettings(context, input, prior = {}) {
  const engineer = row => ({modelConnectionId: row.engineerModelConnectionId, model: row.engineerModel, reasoningEffort: row.engineerReasoningEffort});
  const lead = await modelSettings(context, input, prior, 'leadership');
  const worker = await modelSettings(context, engineer(input), engineer(prior), 'engineer');
  return {...lead, engineerModelConnectionId: worker.modelConnectionId, engineerModel: worker.model, engineerReasoningEffort: worker.reasoningEffort};
}

export function engineerWake({engineerModelConnectionId: modelConnectionId, engineerModel: model, engineerReasoningEffort: reasoningEffort}) {
  if (model == null && reasoningEffort == null) return {};
  return {wakeOverride: { ...(model != null ? {modelConnectionId, model} : {}), ...(reasoningEffort != null ? {reasoningEffort} : {}) }};
}

async function modelSettings(context, input, prior, role) {
  // Older configure clients omit these fields. Only explicit null clears.
  const replace = input.modelConnectionId !== undefined || input.model !== undefined;
  const modelConnectionId = (replace ? input : prior).modelConnectionId ?? null;
  const model = (replace ? input : prior).model ?? null;
  const reasoningEffort = input.reasoningEffort === undefined ? prior.reasoningEffort ?? null : input.reasoningEffort;
  if (replace && (input.modelConnectionId === undefined || input.model === undefined)) fail('model_pair_required');
  if ((modelConnectionId === null) !== (model === null)) fail('model_pair_required');
  if (model !== null || reasoningEffort !== null) {
    const catalog = await leadershipModels(context);
    const choices = model === null ? catalog : catalog.filter(row => row.connectionId === modelConnectionId && row.model === model);
    if (!choices.length) fail(`${role}_model_unavailable`);
    if (reasoningEffort !== null && reasoningEffort !== 'off' && !choices.some(row => row.reasoningEfforts.includes(reasoningEffort))) {
      fail(`${role}_effort_unavailable`);
    }
  }
  return { modelConnectionId, model, reasoningEffort };
}
