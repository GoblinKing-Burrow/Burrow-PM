import { reporting } from './reporting.mjs';
import { toolResult, sections } from './report.mjs';
import { readFile } from 'node:fs/promises';
import { createService, integrationGaps } from './service.mjs';
import { coreOptions } from './core.mjs';
import { fail, object } from './domain.mjs';
const response = (status, body) => ({ status, headers: { 'cache-control': 'no-store' }, body });
export async function activate(context) {
  if (!context.agents?.context?.registerProjectActivity) throw Error('pm_requires_core_project_activity');
  const observe = (phase, fn) => context.telemetry ? context.telemetry.observe(phase, fn) : fn();
  const service = createService(context);
  function route(handler) {
    return async request => {
      try {
        if (request?.auth?.enabled === true && request.auth.authenticated !== true) fail('operator_authentication_required', 401);
        return response(200, { ok: true, ...(await handler(request)) });
      } catch (error) { return response(error.status ?? 503, { ok: false, error: error.code ?? 'pm_operation_failed', message: error.details?.missing ? `Missing required answers: ${error.details.missing.map(q => q.label ?? q).join(', ')}` : (error.code ?? 'PM operation failed').replaceAll('_', ' '), ...(error.details ?? {}) }); }
    };
  }
  if (typeof context.agents.onDeleted !== 'function') throw Error('pm_requires_core_agent_deletion');
  context.agents.onDeleted(service.agentDeleted);
  const reports = reporting(context);
  context.api.get('/reports', route(() => reports.list()));
  context.api.post('/reports', route(request => reports.request(request.body)));
  context.api.get('/options', route(async () => coreOptions(context)));
  context.api.get('/state', route(async () => ({ state: await service.live(), integrationGaps })));
  context.api.post('/operator', route(async request => {
    if (!object(request.body) || !object(request.body.input) || !Number.isInteger(request.body.revision)) fail('request_invalid');
    // Only a matching Core can revoke its independent project directive. Never
    // trust an input flag, or drop PM state when installed on an older host.
    const reset = request.body.action === 'resetProject';
    if (reset && request.auth?.projectContextReset !== true) fail('update_core_to_reset_project', 409);
    if (request.body.action === 'configure' && request.body.input.skillAssignments?.length && request.auth?.projectSkillAssignments !== true) {
      fail('update_core_to_assign_engineer_skills', 409);
    }
    const saved = await service.operator(request.body.action, request.body.input, request.body.revision);
    // A later failure reading a different queue must not turn a committed reset
    // into a rejection that restores the previous Core authority.
    if (reset) return { revision: saved.revision };
    // Core confirms saved project direction only after configure returns.
    // Let the next completion or minute tick notify the new lead.
    if (request.body.action !== 'configure') await service.manage();
    return { state: await service.live() };
  }));
  context.tools.register({
    name: 'pm_project', availability: 'mod-authorized',
    description: 'Use operation guide with projectId for the bundled PM skill. Use projectId @all for a configured All Projects queue, including all_todos across its projects. Card projectId stays native. Use the queue key for dispatch, decisions and worker signals. Coordinate existing Task Board cards through project rules. Only the configured lead can sync/report, recommend, dispatch or withdraw. Queue approval and withdrawal approval come from the operator UI. Dispatch needs live regular Core capabilities, working hours, approved order and runtime availability. If rules.honorTaskAssignments is on, assigned cards (including resumptions) require their current owner. Check blocked for owner issues; unassigned cards remain open. Review handoff notes are optional; Review and Done follow native board permissions. Draft and enqueue propose existing cards without approving dispatch. Use selection all_todos to draft/enqueue all current To Dos, or supply taskIds. Lead: use decision with taskId, question and stable idempotencyKey to park approved work for Operator Decisions. Stop that work before parking. Continue unrelated work. On resumption read the answer in report, include only shareable next steps in dispatch rationale; never disclose private decision text to the room. Report lists activeOrders and unqueuedInProgress. Use report with taskId for the exact decision and card or section and offset for full live pages. Never claim a wake from prose alone.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['operation', 'projectId'], properties: {
      operation: { enum: ['guide', 'enqueue', 'draft', 'decision','sync', 'report', 'recommend', 'dispatch', 'review', 'close', 'withdraw', 'signal', 'handoff'] },
      question:{type:'string'}, context:{type:'string'}, options:{type:'array',items:{type:'string'}}, recommendation:{type:'string'}, idempotencyKey:{type:'string'},
      projectId: { type: 'string', minLength: 1 }, taskId: { type: 'string' }, agentId: { type: 'string' },
      section: { enum: sections }, offset: { type:'integer', minimum:0 },
      selection: { enum: ['all_todos'] },
      taskIds: { type: 'array', items: { type: 'string' }, uniqueItems: true }, rationale: { type: 'string' },
      kind: { enum: ['ack', 'wait', 'blocker', 'next_step', 'missed_handoff', 'stall_declared', 'decision_needed'] },
      evidence: { type: 'array', items: { type: 'string' } },
      handoff: { type: 'object', additionalProperties: false, required: ['done', 'verification', 'open'], properties: { done: { type: 'string' }, verification: { type: 'string' }, open: { type: 'string' }, evidence: { type: 'array', items: { type: 'string' } } } },
    } },
    handler: async (input, caller) => {
      if (input.operation === 'guide') return { ok: true, skill: await readFile(new URL('./burrow-pm/SKILL.md', import.meta.url), 'utf8') };
      try { if (await reports.ownsRun(caller)) fail("reporting_only",403); const result = await observe('dispatch', () => service.tool(input, caller)); await service.manage(); return toolResult(input,result); }
      catch (error) { return { ok: false, error: error.code ?? 'pm_capability_failed', ...(error.details ?? {}) }; }
    },
  });
  context.agents.context.registerProjectActivity(service.projectActive);
  context.operator?.decisions?.onChanged?.(() => service.manage({decisionChanged:true}));
  context.scheduler?.register({id:'working-hours',name:'PM working hours and recovery',cron:'* * * * *',enabled:true},async () => {
    try { await observe('recover', () => service.catchUp()); } catch { context.logger.warn('PM scheduled catch-up deferred; checkpoint retained.'); }
    await observe('schedule', () => service.manage({recover:true})); return {ok:true};
  });
  context.agents.runs.onCompleted(async () => {
    try { await observe('recover', () => service.catchUp()); await service.manage(); } catch { context.logger.warn('PM completion catch-up failed; checkpoint retained.'); }
  });
  // Metadata only; activation never dispatches agents or changes the board.
  try { await observe('recover', () => service.catchUp()); } catch { context.logger.warn('PM startup catch-up unavailable; reports may have incomplete runtime evidence.'); }
  return () => {};
}
