import { inRoom, roomBusy } from './activity.mjs';
import { ALL, combined, includesProject, inventory, membership, elsewhere, cardRules } from './scope.mjs';
import { orders, orderFor, reserved, setOrders, release, unqueued } from './orders.mjs';
import { requestDecision, refreshDecisions, openDecisions } from './decisions.mjs';
import { handoffCheck, eligible, native, nudge, snapshot, answersFor } from './management.mjs';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { config, fail, text, ids, object, validateAnswers, inHours, communication, brief, taskLink, template, answerRules, questionsFor } from './domain.mjs';
import { coreAdapter, engineerWake, leadershipSettings, pinBoard } from './core.mjs';
const KEY = 'pm-state-v1';
const empty = () => ({ version: 1, revision: 0, projects: {}, templates: {}, cursor: null, completions: [], runtimeEvidenceAt: null });
const pinActive = task => ['in_progress', 'review', 'parked'].includes(task.status);
const initial = rules => ({ rules, paused:false, decisions:{}, draft:null, queue: [], recommendation: null, answers: {}, pins: {}, active: null, approvals: {}, evidence: [], snapshot: null });
export function createService(context, { now = () => new Date() } = {}) {
  let tail = Promise.resolve();
  const serial = fn => { const result = tail.then(fn); tail = result.catch(() => {}); return result; };
  const read = async () => {
    const state = structuredClone(await context.settings.get(KEY, empty()));
    state.templates ??= {};
    for (const p of Object.values(state.projects)) {
      setOrders(p, orders(p));
      for (const a of orders(p)) a.channelId ??= p.rules.channelId;
      p.draft ??= null;
      p.rules.instructions ??= '';
      p.rules.overrideStandingRules ??= false;
      p.rules.managementSkillIds ??= [];
      p.rules.skillAssignments ??= [];
      p.rules.defaultTemplateId ??= null;
      for (const key of ['closeAgentIds', 'delegateClose', 'validationRequired']) delete p.rules[key];
      for (const key of Object.keys(p.approvals)) if (key.startsWith('close:')) delete p.approvals[key];
    }
    return state;
  };
  const save = async state => { state.revision++; await context.settings.set(KEY, state); };
  function requireHours(p) {
    if (!inHours(p.rules, now())) fail('outside_working_hours', 409);
  }
  const stamp = () => now().toISOString();
  const event = (p, type, value) => {
    const active = orderFor(p, value.taskId);
    const inline = active?.receipt?.inline && active.agentId === value.agentId;
    p.evidence.push({ id: randomUUID(), at: stamp(), type, ...value, ...(inline ? { handledBy: value.agentId } : {}) });
  };
  const project = (state, id) => (Object.hasOwn(state.projects, id) ? state.projects[id] : fail('project_not_configured', 404));
  function ownTask(p, task) {
    if (!task || !includesProject(p, task.projectId)) fail('task_project_mismatch');
    if (combined(p) && p.queue.includes(task.id) && p.sources?.[task.id] !== task.projectId) fail('task_project_mismatch',409);
    return task;
  }
  function readAnswers(state, p, task) {
    return task.metadata?.burrowPm?.answers ?? state.projects[task.projectId]?.answers?.[task.id]
      ?? state.savedAnswers?.[task.projectId]?.[task.id] ?? answersFor(p,task);
  }
  function binding(p, task) {
    return { taskId:task.id, projectId:task.projectId, directiveScope:p.rules.projectId };
  }
  function lead(p, caller) { if (caller.agentId !== p.rules.leadAgentId) fail('lead_required', 403); }
  function participant(p, caller, task) { if (caller.agentId !== p.rules.leadAgentId && caller.agentId !== task.assignedAgentId) fail('task_owner_required', 403); }
  async function unfinishedPrerequisites(p, core, task) {
    // Native null clears the dependency even when an older alias remains.
    const prerequisites = Object.hasOwn(task, 'prerequisiteTaskId')
      ? (task.prerequisiteTaskId === null ? [] : [task.prerequisiteTaskId])
      : (Array.isArray(task.dependsOn) ? task.dependsOn : [task.dependsOn].filter(Boolean));
    const unfinished = [];
    for (const id of prerequisites) {
      const prerequisite = ownTask(p, await core.task(id));
      if (prerequisite.projectId !== task.projectId) fail('task_project_mismatch');
      if (prerequisite.status !== 'done') unfinished.push(id);
    }
    return unfinished;
  }
  async function reconcile(p, core, tasks = null, actor) {
    tasks ??= await inventory(core, p);
    for (const task of tasks) ownTask(p, task);
    let changed = false;
    if (combined(p)) {
      // A removed project/card must not strand later cards behind a failed read.
      const present = new Set(tasks.map(t => t.id));
      for (const key of ['queue','draft']) {
        if (!p[key]) continue;
        const remaining = p[key].filter(id => present.has(id));
        if (remaining.length !== p[key].length) { p[key] = remaining; changed = true; }
      }
    }
    for (const [id, decision] of Object.entries(p.decisions ?? {})) {
      const task = tasks.find(t => t.id === id);
      if (decision.resumeActive && (!task || task.archived || ['review', 'done', 'cancelled'].includes(task.status) || task.assignedAgentId !== decision.resumeActive.agentId)) {
        event(p, 'decision_resume_released', { taskId: id, activeId: decision.resumeActive.id, reason: task?.status ?? 'deleted' });
        decision.resumeActive = null; p.queue = p.queue.filter(key => key !== id); changed = true;
      }
    }
    for (const a of orders(p)) {
      const task = tasks.find(t => t.id === a.taskId);
      const terminal = !task || task.archived || ['review', 'done', 'cancelled'].includes(task.status);
      if (terminal || (a.phase === 'sent' && (task.status !== 'in_progress' || task.assignedAgentId !== a.agentId))) {
        event(p, 'slot_released', { ...(actor ? {agentId:actor} : {}), taskId: a.taskId, activeId: a.id, reason: task?.status ?? 'deleted' });
        release(p, a); p.queue = p.queue.filter(id => id !== a.taskId); changed = true;
      }
      if (!task || ['done', 'cancelled'].includes(task.status)) delete p.pins[a.taskId];
    }
    return changed;
  }
  async function proposed(state, p, input, { approve = false, core = coreAdapter(context) } = {}) {
    const tasks = await inventory(core, p);
    const other = elsewhere(state, p, now());
    for (const task of tasks) ownTask(p, task);
    if (input.selection !== undefined && input.selection !== 'all_todos') fail('selection_invalid');
    if (input.selection && input.taskIds !== undefined) fail('selection_invalid');
    const byId = new Map(tasks.map(t => [t.id,t]));
    const selected = input.selection === 'all_todos' ? tasks.filter(t => !t.archived && t.status === 'todo' && !other.cards.has(t.id)).map(t => t.id) : ids(input.taskIds);
    for (const id of selected) {
      const task = byId.get(id);
      if (!task || task.archived || !['backlog', 'todo', 'in_progress'].includes(task.status)) fail('task_not_queueable', 409, { taskId: id });
      if (other.cards.has(id)) fail('card_already_in_another_queue', 409, { taskId:id });
      if (approve) validateAnswers(answerRules(cardRules(state,p,task,now()), task), readAnswers(state,p,task), 'queue');
    }
    if (approve && combined(p)) {
      p.sources = Object.fromEntries(selected.map(id => [id,byId.get(id).projectId]));
    }
    return selected;
  }
  function setDraft(p, selected, append) {
    p.draft = append ? [...new Set([...(p.draft ?? p.queue), ...selected])] : selected;
    p.requestedOrder = null; p.recommendation = null;
  }
  function syncPin(p, task) {
    const pin = p.pins[task.id];
    if (!pin) return;
    if (['done', 'cancelled'].includes(task.status)) delete p.pins[task.id];
    else { pin.agentId = task.assignedAgentId; pin.enabled = pinActive(task); pin.title = task.title; }
  }
  async function live(state = null) {
    state = state ? structuredClone(state) : await read();
    const core = coreAdapter(context);
    for (const p of Object.values(state.projects)) {
      delete p.leadTurn;
      p.paused = p.paused !== false;
      p.inHours = inHours(p.rules,now());
      let tasks;
      try { tasks = await inventory(core, p); }
      catch (error) { p.snapshot = null; p.boardError = error.code ?? 'board_read_failed'; continue; }
      for (const t of tasks) ownTask(p, t);
      snapshot(p, tasks, now());
      // The card editor consumes this projection, not the private archive.
      if (combined(p)) for (const t of tasks) {
        const saved = state.savedAnswers?.[t.projectId]?.[t.id];
        if (saved) p.answers[t.id] = t.metadata?.burrowPm?.answers ?? saved;
      }
      const other = elsewhere(state,p,now());
      p.managedElsewhere = tasks.filter(t => other.cards.has(t.id)).map(t => t.id);
    }
    delete state.resetHistory;
    delete state.savedAnswers;
    delete state.completions;
    return state;
  }
  async function manage({ recover = false, decisionChanged = false, projectId } = {}) {
    return serial(async () => {
      const state = await read();
      for (const p of Object.values(state.projects)) {
        try {
          if (projectId !== undefined && p.rules.projectId !== projectId) continue;
          if (!inHours(p.rules, now())) continue;
          const persist = () => save(state);
          if (recover || decisionChanged) await refreshDecisions({context,p,event,save:persist,now,allowed:()=>inHours(p.rules,now())});
          const core = coreAdapter(context, {}, () => requireHours(p));
          const tasks = await inventory(core, p);
          requireHours(p);
          for (const t of tasks) ownTask(p,t);
          if (await reconcile(p, core, tasks)) await persist();
          await nudge({context,p,tasks,completions:completionsFor(state,p),now:now(),clock:now,save:persist,
            elsewhere:elsewhere(state,p,now()), rulesFor:t=>cardRules(state,p,t,now()), readAnswers:t=>readAnswers(state,p,t)});
        } catch (error) { context.logger.warn('PM management deferred', p.rules.projectId, error.code ?? error.message); }
      }
    });
  }
  async function operator(action, input, revision) {
    return serial(async () => {
      const state = await read();
      if (revision !== state.revision) fail('revision_conflict_refresh', 409);
      if (action === 'saveTemplate') {
        const id = input.id === undefined ? randomUUID() : text(input.id, 'template_id', 200);
        if (input.id !== undefined && !Object.hasOwn(state.templates, id)) fail('template_not_found', 404);
        state.templates[id] = template({ ...input, id });
      } else if (action === 'deleteTemplate') {
        const id = text(input.id, 'template_id', 200);
        if (!Object.hasOwn(state.templates, id)) fail('template_not_found', 404);
        delete state.templates[id];
        for (const p of Object.values(state.projects)) if (p.rules.defaultTemplateId === id) p.rules.defaultTemplateId = null;
      } else if (action === 'resetProject') {
        const { projectId } = input;
        if (typeof projectId !== 'string' || text(projectId, 'project_id', 200) !== projectId) fail('project_id_invalid');
        const p = project(state, projectId);
        // Reset detaches this scope, not the board or the operator's decisions.
        // Archive domain records privately; a later configuration starts clean.
        const { snapshot: cached, ...history } = p;
        (state.resetHistory ??= []).push({ ...history, projectId, at: stamp() });
        if (combined(p)) {
          // Bind old global fallbacks to the card's project, never to a future
          // (possibly different) All Projects membership.
          const sources = new Map((cached?.tasks ?? []).map(t => [t.id,t.projectId]));
          for (const [id, answers] of Object.entries(p.answers)) {
            let source = p.answerSources?.[id] ?? p.sources?.[id] ?? sources.get(id);
            if (!source) {
              // Older installations did not bind unqueued answers. If the card
              // is unavailable, keep the unbound data only in the archive.
              try { source = (await coreAdapter(context).task(id)).projectId; }
              catch { continue; }
            }
            if (!source || !includesProject(p, source)) continue;
            ((state.savedAnswers ??= {})[source] ??= {})[id] ??= answers;
          }
        } else if (Object.keys(p.answers).length) {
          (state.savedAnswers ??= {})[projectId] = { ...state.savedAnswers[projectId], ...p.answers };
        }
        delete state.projects[projectId];
      } else if (action === 'configure') {
        const p = Object.hasOwn(state.projects, input.projectId) ? state.projects[input.projectId] : undefined;
        const rules = config({ ...input, questions: input.questions ?? p?.rules.questions ?? [] });
        Object.assign(rules, await leadershipSettings(context, input, p?.rules));
        if (p?.rules.skillAssignments.length && input.skillAssignments === undefined) fail('refresh_settings_to_confirm_engineer_skills', 409);
        if (rules.projectId === ALL) {
          if (input.projectId !== ALL) fail('project_id_invalid');
          rules.projectIds = await membership(context, input);
          rules.name = 'All Projects';
        }
        const directory = (await context.agents.list()).filter(native).map(a => a.id);
        const room = (await context.groupChat.rooms()).rooms.find(r => r.id === rules.channelId);
        if (![rules.leadAgentId, ...(rules.agentIds ?? [])].every(id => directory.includes(id) && room?.participantAgentIds.includes(id))) fail('eligible_project_member_required');
        for (const { agentId } of rules.skillAssignments) {
          if (agentId && (!directory.includes(agentId) || !room.participantAgentIds.includes(agentId) || (rules.agentIds && !rules.agentIds.includes(agentId)))) {
            fail('engineer_skills_require_eligible_worker');
          }
        }
        if (rules.defaultTemplateId && !Object.hasOwn(state.templates, rules.defaultTemplateId)) fail('template_not_found', 404);
        if (p) {
          const changed = ['leadAgentId','channelId','mode','scope','agentIds','instructions','overrideStandingRules','managementSkillIds','skillAssignments','projectIds']
            .filter(key => !isDeepStrictEqual(p.rules[key], rules[key]));
          if (changed.length) {
            // Old intent belongs to the previous configuration. Never submit it
            // under another lead or replay a work order on a room change.
            delete p.leadTurn;
            delete p.dispatchNotice;
            if (orders(p).length || Object.values(p.decisions ?? {}).some(d => d.resumeActive)) {
              event(p, 'authority_changed', { actor:'operator', changed, taskIds: [...orders(p).map(a => a.taskId),
                ...Object.keys(p.decisions ?? {}).filter(id => p.decisions[id].resumeActive)] });
            }
          }
        }
        state.projects[rules.projectId] = p ? { ...p, rules, admission:randomUUID() } : initial(rules);
        if (!p && state.resetHistory?.some(entry => entry.projectId === rules.projectId)) {
          state.projects[rules.projectId].generation = randomUUID();
          state.projects[rules.projectId].configuredAt = stamp();
        }
        if (p && (p.rules.timezone !== rules.timezone || !isDeepStrictEqual(p.rules.hours, rules.hours))) {
          // Do not reinterpret runs from a disabled period under a new schedule.
          state.projects[rules.projectId].configuredAt = stamp();
        }
        if (!p && Object.hasOwn(state.savedAnswers ?? {}, rules.projectId)) {
          state.projects[rules.projectId].answers = state.savedAnswers[rules.projectId];
          delete state.savedAnswers[rules.projectId];
        }
      } else {
        const p = project(state, input.projectId);
        if (action === 'pause' || action === 'resume') {
          p.paused = action === 'pause'; p.admission = randomUUID(); event(p,action,{actor:'operator'});
        } else if (['queue', 'requestRecommendation', 'enqueue', 'draft'].includes(action)) {
          if (inHours(p.rules,now()) && await reconcile(p, coreAdapter(context))) await save(state);
          const queue = await proposed(state, p, input, { approve: action === 'queue' });
          if (action === 'enqueue' || action === 'draft') setDraft(p, queue, action === 'enqueue');
          else if (action === 'requestRecommendation') {
            if (!queue.length) fail('empty_recommendation_request');
            p.requestedOrder = { id:randomUUID(), taskIds:queue }; p.recommendation = null;
          } else {
            if (orders(p).some(a => !queue.includes(a.taskId))) fail('active_task_requires_withdrawal',409);
            if (Object.entries(p.decisions ?? {}).some(([id, d]) => d.resumeActive && !queue.includes(id))) fail('decision_resume_requires_queue',409);
            p.queue = queue; p.draft = null; p.admission = randomUUID(); p.requestedOrder = null; p.recommendation = null;
            event(p, 'queue_approved', { taskIds: queue, actor: 'operator' });
          }
        } else if (action === 'answers') {
          const task = ownTask(p, await coreAdapter(context).task(input.taskId));
          validateAnswers(answerRules(cardRules(state,p,task,now()), task), input.answers, 'save');
          const answers = state.projects[task.projectId]?.answers ?? state.savedAnswers?.[task.projectId] ?? p.answers;
          answers[input.taskId] = input.answers;
          if (combined(p) && answers === p.answers) (p.answerSources ??= {})[task.id] = task.projectId;
        } else if (action === 'pin') {
          const task = ownTask(p,await coreAdapter(context).task(input.taskId));
          if (input.enabled === false) delete p.pins[task.id];
          else {
            if (['done', 'cancelled'].includes(task.status)) fail('terminal_task_pin_invalid');
            p.pins[task.id] = { projectId:task.projectId, objective: text(input.objective, 'objective'), criteria: text(input.criteria, 'criteria'), limits: text(input.limits, 'limits'), agentId: task.assignedAgentId, title: task.title, enabled: pinActive(task) };
          }
        } else if (action === 'approve') {
          if (input.kind !== 'withdraw') fail('approval_kind_invalid');
          const taskId = text(input.taskId, 'task_id');
          const active = orderFor(p, taskId);
          if (!active) fail('active_task_required');
          p.approvals[`${input.kind}:${taskId}`] = { reason: text(input.reason, 'approval_reason'), at: stamp(), actor: 'operator', activeId: active.id };
          event(p, 'operator_approval', { kind: input.kind, taskId, reason: input.reason });
        } else fail('operator_action_invalid');
      }
      await save(state); return state;
    });
  }
  async function tool(input, caller) {
    if (!caller?.agentId) fail('trusted_caller_required', 403);
    return serial(async () => {
      const state = await read(), p = project(state, input.projectId), core = coreAdapter(context, caller, () => requireHours(p));
      requireHours(p);
      const op = input.operation;
      const other = elsewhere(state,p,now());
      // Releasing this queue's own approved reservation never changes another scope.
      if (input.taskId && !['report','sync','withdraw'].includes(op) && other.cards.has(input.taskId)) fail('card_already_in_another_queue',409);
      if (combined(p) && ['signal','review','close','handoff'].includes(op) &&
          !p.queue.includes(input.taskId) && !p.evidence.some(e=>e.type==='work_order' && e.taskId===input.taskId)) fail('card_not_managed_here',409);
      if (['sync', 'report', 'recommend', 'dispatch', 'withdraw','decision','enqueue','draft'].includes(op)) lead(p, caller);
      let inlineBinding;
      if (op === 'enqueue' || op === 'draft') {
        setDraft(p, await proposed(state, p, input, {core}), op === 'enqueue');
        event(p, 'draft_updated', { actor: caller.agentId, taskIds: p.draft });
        await save(state); return { ok: true, draft: p.draft, queue: p.queue, revision: state.revision };
      }
      if (op === 'decision') {
        const task = ownTask(p,await core.task(input.taskId));
        const active = orderFor(p, task.id);
        if (active && (task.status !== 'in_progress' || task.assignedAgentId !== active.agentId)) fail('active_task_changed',409);
        return requestDecision({context,p,task,input,event,save:()=>save(state),now,allowed:()=>inHours(p.rules,now())});
      }
      if (op === 'sync' || op === 'report') {
        const tasks = await inventory(core, p);
        if (!Array.isArray(tasks)) fail('tasks_response_invalid', 502);
        for (const task of tasks) { ownTask(p, task); syncPin(p, task); }
        await reconcile(p, core, tasks);
        snapshot(p, tasks, now());
        const room = await core.channel(p.rules.channelId);
        requireHours(p);
        const roster = (await context.agents.list()).filter(native).map(a=>a.id);
        const agentIds = roster.filter(id=>room.channel?.participantAgentIds.includes(id)), activity = { runs: [] };
        for (let i = 0; i < agentIds.length; i += 100) {
          requireHours(p);
          const page = await context.agents.runs.activity({ agentIds: agentIds.slice(i, i + 100) });
          if (!Array.isArray(page.runs)) fail('activity_unknown', 503);
          activity.runs.push(...page.runs);
        }
        const evidence = [...p.evidence, ...completionsFor(state,p).filter(e => inRoom(e, p.rules.channelId) && tasks.some(t => t.assignedAgentId === e.agentId)).map(e => ({ type: 'runtime_completion', ...e }))];
        const concerns = await collectConcerns(state, p, core, tasks, activity, caller);
        const latestSignals = new Map();
        for (const e of p.evidence) {
          if (['work_order', 'slot_released', 'withdrawn', 'decision_parked', 'decision_settled', 'review', 'closed'].includes(e.type)) latestSignals.delete(e.taskId);
          if (['ack', 'wait', 'blocker', 'next_step', 'stall_declared', 'decision_needed'].includes(e.type)) latestSignals.set(e.taskId, e);
        }
        const dependencyBlocks = [];
        for (const task of tasks.filter(t => !['done', 'cancelled'].includes(t.status))) {
          const prerequisites = await unfinishedPrerequisites(p, core, task);
          if (prerequisites.length) dependencyBlocks.push({ type: 'dependency', taskId: task.id, link: taskLink(task.id), prerequisiteTaskIds: prerequisites, prerequisiteLinks: prerequisites.map(taskLink) });
        }
        const currentSignals = [...latestSignals.values()].filter(e => tasks.some(t => t.id === e.taskId && !['done', 'cancelled'].includes(t.status)));
        // Avoid persisting a second copy of the entire board for All Projects.
        const observed = p.snapshot.tasks;
        if (combined(p)) delete p.snapshot;
        await save(state);
        return { ok: true, observedAt: stamp(), rules:p.rules, paused:p.paused !== false, inHours:inHours(p.rules,now()), requestedOrder:p.requestedOrder,
          queue:p.queue, draft:p.draft, activeOrders:orders(p), unqueuedInProgress:unqueued(p,tasks).filter(t=>!other.cards.has(t.id)).map(t=>t.id), dispatchNotice:p.dispatchNotice, decisions:p.decisions, pending:openDecisions(p), eligibleAgents:roster.filter(id=>!reserved(p,id) && !other.workers.has(id) && room.channel?.participantAgentIds.includes(id) && (!p.rules.agentIds || p.rules.agentIds.includes(id)) && !roomBusy(activity.runs,id,p.rules.channelId,caller)), landed: observed.filter(t => t.status === 'done'), active: p.active, tasks: observed, concerns, evidence, runtimeActivity: activity, room, blocked: [...dependencyBlocks, ...currentSignals.filter(e => ['blocker', 'wait'].includes(e.type))], stalled: currentSignals.filter(e => e.type === 'stall_declared' && !dependencyBlocks.some(block => block.taskId === e.taskId)), needsOperatorDecision: currentSignals.filter(e => e.type === 'decision_needed'), approvedDecisions: Object.entries(p.approvals), runtimeEvidenceCheckpoint: { cursor: state.cursor, at: state.runtimeEvidenceAt }, gaps: integrationGaps };
      }
      if (op === 'recommend') {
        const taskIds = ids(input.taskIds), rationale = text(input.rationale, 'rationale');
        const tasks = await inventory(core, p);
        for (const task of tasks) ownTask(p, task);
        if (taskIds.some(id => !tasks.some(t => t.id === id))) fail('recommendation_task_unknown');
        if (p.requestedOrder && !isDeepStrictEqual([...p.requestedOrder.taskIds].sort(),[...taskIds].sort())) fail('recommendation_membership_mismatch');
        p.requestedOrder = null;
        p.recommendation = { taskIds, rationale, at: stamp(), agentId: caller.agentId };
      } else if (op === 'dispatch') {
        if (p.paused !== false) fail('dispatch_paused',409);
        if (await reconcile(p, core)) await save(state);
        const agentId = text(input.agentId, 'agent_id'), rationale = text(input.rationale, 'availability_rationale');
        if (reserved(p, agentId) || other.workers.has(agentId)) fail('worker_slot_occupied', 409);
        if (input.taskId && orderFor(p, input.taskId)) fail('task_already_reserved', 409);
        requireHours(p);
        const agents = await context.agents.list();
        if (!agents.some(a=>a.id === p.rules.leadAgentId && native(a))) fail('lead_unavailable',409);
        if ((p.rules.agentIds && !p.rules.agentIds.includes(agentId)) || !agents.some(a => a.id === agentId && native(a))) fail('assignee_unavailable', 409);
        requireHours(p);
        const activity = await context.agents.runs.activity({ agentIds: [agentId] });
        if (!Array.isArray(activity.runs)) fail('activity_unknown', 503);
        if (roomBusy(activity.runs,agentId,p.rules.channelId,caller)) {
          // No assignment or wake was attempted. Retry the lead, not the send.
          if (p.dispatchNotice && p.dispatchNotice.busyAgent !== agentId) {
            p.dispatchNotice.busyAgent = agentId; await save(state);
          }
          fail('assignee_runtime_busy', 409);
        }
        const room = await core.channel(p.rules.channelId);
        if (!room.channel?.participantAgentIds?.includes(agentId) || !room.channel.participantAgentIds.includes(p.rules.leadAgentId)) fail('project_chat_participants_required', 409);
        let task;
        for (const id of p.queue) {
          const candidate = ownTask(p, await core.task(id));
          if (other.cards.has(id)) continue;
          if (!eligible(p,candidate)) continue;
          if ((await unfinishedPrerequisites(p, core, candidate)).length) continue;
          validateAnswers(answerRules(cardRules(state,p,candidate,now()), candidate), readAnswers(state,p,candidate), 'queue');
          task = candidate; break;
        }
        if (!task) fail('no_eligible_queued_task', 409);
        if (input.taskId && input.taskId !== task.id) fail('queue_changed',409);
        requireHours(p);
        const decision = p.decisions?.[task.id];
        const active = { id: randomUUID(), projectId:task.projectId, taskId: task.id, agentId, at: stamp(), phase: 'reserved', channelId: p.rules.channelId, mode: p.rules.mode, rationale, activity: { runs: activity.runs.filter(r => inRoom(r, p.rules.channelId)) } };
        if (decision?.resumeActive) { active.resumedFrom = decision.resumeActive.id; decision.resumeActive = null; }
        setOrders(p, [...orders(p),active]); delete p.dispatchNotice; await save(state); // Durable admission before any Core side effect.
        const assigned = await core.patch(task, { assignedAgentId: agentId, status: 'in_progress' });
        ownTask(p, assigned);
        if (assigned.id !== task.id || assigned.projectId !== task.projectId || assigned.status !== 'in_progress' || assigned.assignedAgentId !== agentId) fail('assignment_not_confirmed', 409);
        syncPin(p, assigned);
        if (agentId === caller.agentId) {
          // The live caller is the assignee. Core forbids group self-wakes.
          inlineBinding = binding(p, task);
          active.receipt = { inline: true, runId: caller.runId ?? null };
        } else {
          active.phase = 'assigned'; await save(state);
          // A transport error after this checkpoint is ambiguous. Never auto-retry this non-idempotent API.
          active.phase = 'sending'; await save(state);
          const answers = readAnswers(state,p,task);
          const details = questionsFor(cardRules(state,p,task,now()), task).map(q => ({question:q.label,answer:answers[q.id] ?? null}));
          const message = `@${agentId} Work order ${active.id}: ${task.title}\nCard: ${taskLink(task.id)}\nProject: ${task.projectId}${combined(p) ? `\nPM queue: @all. Use projectId @all for pm_project calls. Read projects_read for ${task.projectId} for native project paths and requirements.` : ''}\nCard data: ${JSON.stringify({description:task.description,details,decision:decision?.answer ? {answered:true,reference:decision.id} : null})}\nAuthority: ${p.rules.mode}\n${p.rules.mode === 'delegated' ? `Delegated scope: ${p.rules.scope}` : 'Execute approved queued work; operator decisions remain with the operator.'}\nLead: @${p.rules.leadAgentId}${decision?.answer ? `\nLead direction for answered decision: ${rationale}` : ''}\nUse pm_project signal ack and signal wait for registered waits. Optional handoff notes can be saved with pm_project review. If a decision is needed, stop work on this card. A decision_needed signal notifies the lead through PM during working hours. On resumption use the lead’s scoped direction, not a new grant.\n${communication}`;
          active.receipt = await core.wake(p.rules.channelId, agentId, message, {...binding(p,task), ...engineerWake(p.rules)});
        }
        active.phase = 'sent'; event(p, 'work_order', { activeId: active.id, taskId: task.id, agentId, receipt: active.receipt });
      } else if (op === 'withdraw') {
        const active = orderFor(p, input.taskId);
        if (!active) fail('active_task_required');
        const approval = p.approvals[`withdraw:${input.taskId}`];
        if (!approval || approval.activeId !== active.id) fail('operator_withdrawal_approval_required', 403);
        const task = ownTask(p, await core.task(input.taskId));
        // Retain board workflow state and pin. The operator deliberately releases the slot.
        event(p, 'withdrawn', { taskId: task.id, activeId: active.id, approval });
        p.queue = p.queue.filter(id => id !== task.id); release(p, active); delete p.approvals[`withdraw:${task.id}`];
      } else if (op === 'review') {
        const task = ownTask(p, await core.task(input.taskId)); participant(p, caller, task);
        const handoff = input.handoff;
        let recorded = task;
        if (handoff !== undefined) {
          for (const key of ['done', 'verification', 'open']) text(handoff?.[key], `handoff_${key}`);
          if (handoff.evidence !== undefined && (!Array.isArray(handoff.evidence) || handoff.evidence.some(x => typeof x !== 'string' || !/^(https?:\/\/|\/api\/)/.test(x)))) fail('handoff_evidence_invalid');
          recorded = ownTask(p, await core.patch(task, { metadata: { ...task.metadata, burrowPm: { ...task.metadata?.burrowPm, handoff } } }));
          if (!isDeepStrictEqual(recorded.metadata?.burrowPm?.handoff, handoff)) fail('handoff_not_persisted', 409);
        }
        const reviewed = ownTask(p, await core.patch(recorded, { status: 'review' }));
        if (reviewed.status !== 'review') fail('review_not_confirmed', 409);
        event(p, 'review', { taskId: task.id, agentId: caller.agentId, ...(handoff ? { handoff } : {}) });
        await reconcile(p, core, null, caller.agentId);
      } else if (op === 'close') {
        const task = ownTask(p, await core.task(input.taskId)); participant(p, caller, task);
        const closed = ownTask(p, await core.patch(task, { status: 'done' }));
        if (closed.status !== 'done') fail('closure_not_confirmed', 409);
        delete p.pins[task.id];
        event(p, 'closed', { taskId: task.id, agentId: caller.agentId });
        await reconcile(p, core, null, caller.agentId);
      } else if (op === 'signal') {
        const task = ownTask(p, await core.task(input.taskId)); participant(p, caller, task);
        if (!['ack', 'wait', 'blocker', 'next_step', 'missed_handoff', 'stall_declared', 'decision_needed'].includes(input.kind)) fail('signal_kind_invalid');
        if (['missed_handoff', 'stall_declared'].includes(input.kind)) lead(p, caller);
        if (input.kind === 'missed_handoff' && (!input.agentId || !input.evidence?.length)) fail('missed_handoff_recipient_and_evidence_required');
        if (input.kind === 'stall_declared') {
          if ((await unfinishedPrerequisites(p, core, task)).length) fail('dependency_wait_not_stalled', 409);
          const latest = p.evidence.filter(e => e.taskId === task.id && ['wait', 'blocker', 'next_step'].includes(e.type)).at(-1);
          if (latest && ['wait', 'blocker'].includes(latest.type)) fail('waiting_work_not_stalled', 409);
        }
        const order = orderFor(p, task.id);
        const observedCursor = order && completionsFor(state,p).findLast(e =>
          e.agentId === order.agentId && inRoom(e, order.channelId))?.cursor;
        event(p, input.kind, { observedCursor, recipient: input.agentId ?? null, taskId: task.id, activeId: orderFor(p, task.id)?.id ?? null, agentId: caller.agentId, reason: text(input.rationale, 'evidence_reason'), evidence: input.evidence ?? [] });
      } else if (op === 'handoff') {
        const task = ownTask(p, await core.task(input.taskId)); participant(p, caller, task);
        const recipient = text(input.agentId, 'recipient'), reason = text(input.rationale, 'handoff');
        if (recipient === caller.agentId) fail('self_handoff_unnecessary', 409);
        // Record intent before the non-idempotent wake; uncertainty stays visible.
        event(p, 'handoff_sending', { taskId: task.id, recipient, agentId: caller.agentId }); await save(state);
        const receipt = await core.wake(p.rules.channelId, recipient, `@${recipient} Actionable handoff for ${task.title}: ${reason}\n${taskLink(task.id)}\nProject: ${task.projectId} · PM queue: ${p.rules.projectId}\n${communication}`,binding(p,task));
        event(p, 'handoff_woken', { taskId: task.id, recipient, receipt });
      } else fail('tool_operation_invalid');
      await save(state);
      const result = { ok: true, revision: state.revision };
      if (caller.agentId === p.rules.leadAgentId) result.project = p;
      if (inlineBinding) {
        result.projectSkillBinding = inlineBinding;
        result.nextAction = 'Assigned to you in this turn. No wake sent. Read the card and native project requirements. Apply the attached engineer skill guidance for this card only; continue within approved scope.';
      } else if (op === 'review' && caller.agentId !== p.rules.leadAgentId) {
        result.nextAction = `Review records the card status without a targeted wake. The handoff operation can wake @${p.rules.leadAgentId}. ${communication}`;
      }
      return result;
    });
  }
  async function collectConcerns(state, p, core, tasks, activity, caller) {
    // Terminal runs are evidence for the lead, never automatic stall declarations.
    const concerns = [];
    for (const a of orders(p)) {
      const task = tasks.find(t => t.id === a.taskId);
      const check = handoffCheck(p, a, completionsFor(state,p));
      if (check && a.phase === 'sent' && !roomBusy(activity.runs, a.agentId, a.channelId, caller, a) &&
          task?.status === 'in_progress' && task.assignedAgentId === a.agentId &&
          !(await unfinishedPrerequisites(p, core, task)).length)
        concerns.push({ taskId: a.taskId, reason: check.reason, evidence: check.evidence });
      if (a.phase !== 'sent') concerns.push({ taskId: a.taskId, reason: 'dispatch_receipt_uncertain_operator_reconciliation_required' });
    }
    return concerns;
  }
  function observedInWindow(p, e) {
    const at = e.completedAt ?? e.startedAt;
    return (!p.configuredAt || e.startedAt >= p.configuredAt) && (!at || inHours(p.rules, new Date(at)));
  }
  function completionsFor(state,p) {
    return state.completions.filter(e => observedInWindow(p,e));
  }
  async function catchUp() {
    return serial(async () => {
      const state = await read();
      let hasMore = true;
      while (hasMore) {
        const active = Object.values(state.projects).filter(p => inHours(p.rules, now()));
        if (!active.length) return;
        const page = await context.agents.runs.list({ cursor: state.cursor, limit: 100 });
        if (!Array.isArray(page.events) || (page.hasMore && (typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor === state.cursor))) fail('completion_page_invalid', 502);
        // Only keep the latest run per project-room participant. Unrelated
        // private activity must never leak through a lead report or fill settings.
        const channels = p => [p.rules.channelId, ...orders(p).map(a => a.channelId)];
        const rooms = active.filter(p => inHours(p.rules,now())).map(p => ({ p, ids: new Set(channels(p)) }));
        if (!rooms.length) return;
        const configured = new Set(Object.values(state.projects).flatMap(channels));
        const latest = new Map();
        function retain(e, ids, p) {
          for (const id of ids) if (inRoom(e, id)) {
            if (p && !observedInWindow(p,e)) return;
            latest.set(JSON.stringify([id, e.agentId]), e);
            return;
          }
        }
        for (const e of state.completions) retain(e, configured);
        for (const e of page.events) {
          for (const {p, ids} of rooms) retain(e, ids, p);
        }
        state.completions = [...latest.values()];
        state.cursor = page.nextCursor ?? state.cursor; hasMore = page.hasMore === true; state.runtimeEvidenceAt = stamp();
        await context.settings.set(KEY,state);
      }
    });
  }
  // Only Core supplies execution scope. An assignment or ambient checkout is
  // not evidence that this turn belongs to a task.
  async function shared({ agentId, taskScope }, options = {}) {
    const { taskId, projectId } = taskScope ?? {};
    const none = { context: [] };
    if (![agentId, taskId, projectId].every(id => typeof id === 'string' && id.trim())) return none;
    return serial(async () => {
      const state = await read();
      const active = p => inHours(p.rules, now());
      const projects = Object.values(state.projects).filter(p => includesProject(p, projectId) && active(p));
      const board = pinBoard(context);
      if (!projects.length || !board.available) return none;
      const task = await board.task(projectId, taskId, options);
      const legacy = [];
      let changed = false;
      for (const p of projects) {
        if (!active(p) || !Object.hasOwn(p.pins, taskId)) continue;
        const pin = p.pins[taskId];
        if ((pin.projectId ?? p.rules.projectId) !== projectId) continue;
        const before = structuredClone(pin);
        if (!task) delete p.pins[taskId];
        else { ownTask(p, task); syncPin(p, task); }
        if (!isDeepStrictEqual(before, p.pins[taskId])) changed = true;
        if (p.pins[taskId]?.enabled) legacy.push(p);
      }
      if (changed) await save(state);
      if (!task || task.assignedAgentId !== agentId || !pinActive(task)) return none;
      const fields = task.metadata?.burrowPm;
      if (fields && Object.hasOwn(fields, 'pin')) {
        const pin = fields.pin;
        if (!projects.some(active) || !pin || !['objective', 'criteria', 'limits'].every(k => typeof pin[k] === 'string' && pin[k].trim())) return none;
        return { context: [{ name: 'pm-card-1', content: brief(task, pin) }] };
      }
      return { context: legacy.filter(active).map((p, index) => ({ name: `pm-task-${index + 1}`, content: brief(task, p.pins[taskId]) })) };
    });
  }
  // Called during dispatch as well as prompt assembly; never queue behind
  // the dispatch awaiting this response. Read committed settings only.
  async function projectActive({ projectId, bound, privateRecipient }) {
    if (!bound && !privateRecipient) return false;
    const { projects } = await read();
    return Object.hasOwn(projects, projectId) && inHours(projects[projectId].rules, now());
  }
  // Core fences ID reuse until this callback succeeds. Commit all queues in
  // one revision under the same lock as dispatch, including off-hours queues.
  async function agentDeleted({ agentId }) {
    if (typeof agentId !== 'string' || !agentId.trim()) fail('deleted_agent_invalid');
    return serial(async () => {
      const state = await read();
      const retained = (state.completions ?? []).filter(e => e.agentId !== agentId);
      let dirty = retained.length !== state.completions?.length;
      state.completions = retained;
      for (const p of Object.values(state.projects)) {
        const r = p.rules;
        const lostLead = r.leadAgentId === agentId;
        const affected = lostLead || r.agentIds?.includes(agentId) ||
          r.skillAssignments.some(a => a.agentId === agentId) ||
          p.dispatchNotice?.busyAgent === agentId || p.recommendation?.agentId === agentId;
        const released = new Set();
        for (const order of orders(p)) {
          if (order.agentId !== agentId) continue;
          released.add(order.taskId);
          release(p, order);
        }
        for (const [taskId, decision] of Object.entries(p.decisions ?? {})) {
          if (decision.resumeActive?.agentId !== agentId) continue;
          decision.resumeActive = null;
          released.add(taskId);
        }
        for (const pin of Object.values(p.pins)) {
          if (pin.agentId !== agentId) continue;
          pin.agentId = null;
          pin.enabled = false;
          dirty = true;
        }
        if (p.snapshot?.tasks?.some(t => t.assignedAgentId === agentId)) {
          p.snapshot = null;
          dirty = true;
        }
        if (!affected && !released.size) continue;
        dirty = true;
        if (lostLead) {
          Object.assign(r, { leadAgentId: null, mode: 'queue-only', scope: '', overrideStandingRules: false });
          p.inHours = false;
        }
        // An explicit empty worker list must never become unrestricted.
        if (r.agentIds) r.agentIds = r.agentIds.filter(id => id !== agentId);
        r.skillAssignments = r.skillAssignments.filter(a => a.agentId !== agentId);
        if (p.recommendation?.agentId === agentId) p.recommendation = null;
        // Match normal unassignment reconciliation, including uncertain sends.
        for (const id of released) delete p.approvals[`withdraw:${id}`];
        p.queue = p.queue.filter(id => !released.has(id));
        delete p.leadTurn;
        delete p.dispatchNotice;
        p.admission = randomUUID();
        event(p, 'authority_changed', { reason: 'agent_deleted', taskIds: [...released] });
      }
      if (dirty) await save(state);
      return { ok: true };
    });
  }
  return { read, live, manage, operator, tool, catchUp, shared, projectActive, agentDeleted };
}
export const integrationGaps = [
  'Board writes and work orders require a live lead or worker tool invocation. The scheduler only notifies the lead.',
  'Core prerequisiteTaskId is enforced by PM dispatch: only a Done prerequisite permits admission. Native database migration and deployed board behavior require separate installation verification.',
  'Pins are reread from Core at shared-context resolution, so external owner/status changes and deletions land without a lead sync. Only a trusted task scope in active hours triggers a single-card read for metadata and legacy pins. A failed read never supplies stale pin content. Already captured turns keep their snapshot: an executing turn is not invalidated, and a read cannot be atomic with a later concurrent board edit.',
  'The regular group bridge returns native durable delivery receipts but has no caller-selected replay key. Ambiguous dispatch keeps that card and worker reserved until operator-approved reconciliation; handoff wake retries may duplicate.',
  'PM writes require the expected task snapshot. External writes bypass PM gates; a conflict requires fresh review, not automatic replay.',
  'Regular group-chat send supports explicit targets and optional noWake. PM work orders for other agents and handoffs request a wake and require actual run receipts.',
  'Runtime completions/activity do not encode structured waits, acknowledgments or intended next recipients. These are registered through structured PM signals; PM does not parse room prose.',
];
