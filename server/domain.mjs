export function fail(code, status = 400, details = {}) {
  throw Object.assign(new Error(code), { code, status, details });
}
export function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
export function text(value, name, max = 20000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(`${name}_invalid`);
  if (['__proto__', 'constructor', 'prototype'].includes(value.trim())) fail(`${name}_invalid`);
  return value.trim();
}
export function ids(value) {
  if (!Array.isArray(value) || value.some(x => typeof x !== 'string' || !x.trim() || ['__proto__', 'constructor', 'prototype'].includes(x)) || new Set(value).size !== value.length) fail('ids_invalid');
  return value;
}
function skillAssignments(rows = []) {
  if (!Array.isArray(rows)) fail('skill_assignments_invalid');
  const targets = new Set();
  return rows.map(row => {
    if (!object(row) || row.scope !== 'assignee' || Object.keys(row).some(key => !['scope','skillIds','agentId'].includes(key))) fail('skill_assignment_invalid');
    const agentId = Object.hasOwn(row, 'agentId') ? text(row.agentId, 'agent_id', 200) : undefined;
    if (agentId !== row.agentId || targets.has(agentId)) fail('skill_assignment_target_invalid');
    targets.add(agentId);
    const skillIds = ids(row.skillIds);
    if (!skillIds.length || skillIds.some(id => id !== id.trim())) fail('skill_assignment_skills_invalid');
    return { scope: 'assignee', skillIds, ...(agentId ? { agentId } : {}) };
  });
}
export function config(input) {
  if (!object(input)) fail('project_invalid');
  const result = {
    projectId: text(input.projectId, 'project_id', 200),
    ...(input.name === undefined || input.name === '' ? {} : { name: text(input.name, 'name', 240) }),
    ...(input.agentIds === undefined ? {} : { agentIds: ids(input.agentIds) }),
    leadAgentId: text(input.leadAgentId, 'lead', 200), channelId: text(input.channelId, 'channel', 200),
    mode: input.mode, scope: input.mode === 'delegated' ? input.scope ?? '' : '', timezone: input.timezone,
    hours: input.hours, questions: input.questions ?? [],
    instructions: input.instructions === undefined ? '' : optionalText(input.instructions, 'instructions'),
    overrideStandingRules: input.overrideStandingRules === true,
    managementSkillIds: ids(input.managementSkillIds ?? []),
    skillAssignments: skillAssignments(input.skillAssignments),
    defaultTemplateId: input.defaultTemplateId == null ? null : text(input.defaultTemplateId, 'template_id', 200),
  };
  if (!['queue-only', 'delegated'].includes(result.mode)) fail('authority_mode_invalid');
  if (result.mode === 'delegated') text(result.scope, 'delegation_scope');
  try { new Intl.DateTimeFormat('en', { timeZone: result.timezone }).format(); } catch { fail('timezone_invalid'); }
  if (typeof result.timezone !== 'string' || !result.timezone) fail('timezone_invalid');
  if (!object(result.hours) || !Array.isArray(result.hours.days) || result.hours.days.some(d => !Number.isInteger(d) || d < 0 || d > 6)) fail('working_days_invalid');
  for (const key of ['start', 'end']) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(result.hours[key])) fail('working_hours_invalid');
  if (result.hours.start === result.hours.end) fail('working_hours_empty');
  result.questions = questions(result.questions);
  return result;
}
export function optionalText(value, name) {
  if (typeof value !== 'string' || value.length > 20000) fail(`${name}_invalid`);
  return value.trim();
}
export function questions(value) {
  if (!Array.isArray(value)) fail('questions_invalid');
  const seen = new Set();
  return value.map(q => {
    if (!object(q) || !['optional', 'save', 'queue'].includes(q.requirement)) fail('question_invalid');
    const id = text(q.id, 'question_id', 100);
    if (seen.has(id)) fail('question_duplicate');
    seen.add(id);
    return { id, label: text(q.label, 'question_label', 500), requirement: q.requirement };
  });
}
export function template(input) {
  if (!object(input)) fail('template_invalid');
  return { id: text(input.id, 'template_id', 200), name: text(input.name, 'template_name', 240), questions: questions(input.questions) };
}
// A saved snapshot is authoritative, including an explicit opt-out. Library
// edits and project defaults only affect the native editor's next selection.
export function questionsFor(project, task) {
  const fields = task.metadata?.burrowPm;
  if (!fields || !Object.hasOwn(fields, 'template')) return questions(project.questions ?? []);
  return fields.template === null ? [] : template(fields.template).questions;
}
export const answerRules = (project, task) => ({ questions: questionsFor(project, task) });
export function inHours(project, at = new Date()) {
  // A saved queue without a lead has no active direction, even in working hours.
  if (project.leadAgentId === null) return false;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: project.timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(p => [p.type, p.value]));
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  const time = `${parts.hour}:${parts.minute}`, { start, end, days } = project.hours;
  return start < end ? days.includes(day) && time >= start && time < end
    : (days.includes(day) && time >= start) || (days.includes((day + 6) % 7) && time < end);
}
export function validateAnswers(project, answers, action) {
  if (!object(answers) || Object.values(answers).some(a => typeof a !== 'string')) fail('answers_invalid');
  const missing = project.questions.filter(q => (q.requirement === 'save' || (action === 'queue' && q.requirement === 'queue')) && (!Object.hasOwn(answers, q.id) || !answers[q.id].trim()));
  if (missing.length) fail('missing_answers', 422, { missing: missing.map(q => ({ id: q.id, label: q.label })) });
}
export const communication = 'PM does not require separate room updates. Follow operator and project instructions for communication and reporting.';
export const taskLink = id => `/?task=${encodeURIComponent(id)}`;
export function brief(task, pin) {
  return `Task ${task.id}: ${task.title}\n${taskLink(task.id)}\nObjective: ${pin.objective}\nCompletion criteria: ${pin.criteria}\nScope limits: ${pin.limits}\nThis brief preserves context; it does not wake you or authorize more work.`;
}

// Translate Core's native single prerequisite to the dispatch domain's references.
// A present native field is authoritative, including null (dependency cleared).
export function coreTask(task) {
  if (!object(task) || !Object.hasOwn(task, 'prerequisiteTaskId')) return task;
  const prerequisite = task.prerequisiteTaskId;
  if (prerequisite !== null && (typeof prerequisite !== 'string' || !prerequisite.trim())) fail('core_prerequisite_invalid', 502);
  return { ...task, dependsOn: prerequisite === null ? [] : [prerequisite] };
}
