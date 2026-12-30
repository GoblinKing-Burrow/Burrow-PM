import { renderReporting } from './reporting.js';
import {
  area,
  button,
  check,
  client,
  catalogChoice,
  el,
  feedback,
  field,
  label,
  radioChoices,
  styles,
} from './common.js';
const modes = [
  { id: 'queue-only', label: 'Queue only' },
  { id: 'delegated', label: 'Delegated within scope' },
];
const requirements = [
  { id: 'optional', label: 'Optional' },
  { id: 'save', label: 'Required to save' },
  { id: 'queue', label: 'Required to queue' },
];
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const group = (title, ...children) =>
  el(
    'fieldset',
    { class: 'settings-group settings-stack', 'aria-label': title },
    el('h3', { text: title }),
    ...children,
  );
const hint = (text) => el('p', { class: 'pm-muted', text });
const checkbox = (text, control) =>
  el('label', { class: 'settings-checkbox-row' }, control, text);
const actions = (...children) =>
  el('div', { class: 'pm-actions' }, ...children);
const submit = (text) =>
  el('button', { type: 'submit', class: 'primary', text });
const fingerprint = (value) => JSON.stringify(value);
const idList = (value) =>
  Array.isArray(value) && value.every((id) => typeof id === 'string');

function modelSettings(title, inheritLabel, models = [], rules, { runtimeEffort = false } = {}) {
  const option = (value, text) => el('option', { value, text });
  const providers = new Map();
  for (const row of models) {
    if (!providers.has(row.connectionId)) {
      providers.set(row.connectionId, {
        name: `${row.connectionLabel}${row.pool ? ' (pool)' : ''}`,
        models: new Map(),
      });
    }
    providers.get(row.connectionId).models.set(row.model, row);
  }
  const provider = el('select', {}, option('', inheritLabel));
  const model = el('select');
  const names = new Map();
  for (const [id, { name }] of providers) {
    if (!names.has(name)) names.set(name, []);
    names.get(name).push(id);
  }
  for (const [id, { name }] of providers) {
    const matches = names.get(name);
    const text = matches.length > 1 ? `${name} · ${matches.indexOf(id) + 1}` : name;
    provider.append(option(id, text));
  }
  // Keep stale pins visible, but don't offer them as new choices.
  function restore(select, value) {
    if (!value) return;
    select.value = value;
    if (select.selectedIndex < 0) {
      const missing = option(value, `Unavailable (${value})`);
      missing.disabled = true;
      select.append(missing);
      missing.selected = true;
    }
  }
  function showModels() {
    const choices = providers.get(provider.value)?.models;
    model.disabled = !choices;
    model.replaceChildren();
    if (!provider.value) model.append(option('', inheritLabel));
    for (const row of choices?.values() ?? []) {
      model.append(option(row.model, row.label || row.model));
    }
  }
  restore(provider, rules?.modelConnectionId);
  showModels();
  restore(model, rules?.model);

  const effort = runtimeEffort ? null : el('select');
  function showEfforts(value) {
    if (!effort) return;
    const offered = provider.value
      ? providers.get(provider.value)?.models.get(model.value)?.reasoningEfforts ?? []
      : models.flatMap((row) => row.reasoningEfforts);
    effort.replaceChildren(option('', inheritLabel));
    for (const id of new Set(['off', ...offered])) {
      effort.append(option(id, id.charAt(0).toUpperCase() + id.slice(1)));
    }
    restore(effort, value);
  }
  showEfforts(rules?.reasoningEffort);
  provider.addEventListener('change', () => {
    showModels();
    showEfforts(effort?.value);
  });
  model.addEventListener('change', () => showEfforts(effort?.value));
  return {
    node: group(
      title,
      el('div', { class: 'pm-model-settings' },
        label('Provider', provider), label('Model', model),
        effort ? label('Reasoning effort', effort) : el('div', { class: 'field' },
          'Reasoning effort', el('span', { text: 'Inherited from runtime for scheduled group turns.' }))),
    ),
    read() {
      return {
        modelConnectionId: provider.value || null,
        model: model.value || null,
        reasoningEffort: effort ? effort.value || null : rules?.reasoningEffort ?? null,
      };
    },
  };
}

function checklist(items, saved, description) {
  const selected = new Set(saved);
  const list = el('div', {
    class: 'pm-checks',
    role: 'group',
    'aria-label': description,
  });
  function render(candidates = items) {
    const byId = new Map(candidates.map((item) => [item.id, item.label]));
    const ids = new Set([...byId.keys(), ...selected]);
    list.replaceChildren(
      ...[...ids].map((id) => {
        const box = check(selected.has(id));
        box.addEventListener('change', () => {
          if (box.checked) selected.add(id);
          else selected.delete(id);
          if (!byId.has(id)) box.disabled = !box.checked;
        });
        return el('label', {}, box, byId.get(id) ?? `Unavailable (${id})`);
      }),
    );
    if (!ids.size) list.append(hint('None available.'));
  }
  render();
  return { list, render, read: () => [...selected].sort() };
}

function engineerSkills(items, saved) {
  const selections = new Map(
    saved.map(({ agentId, skillIds }) => [agentId, skillIds]),
  );
  const shared = checklist(
    items,
    selections.get(undefined) ?? [],
    'All engineers',
  );
  selections.delete(undefined);
  const individuals = el('div', { class: 'pm-stack' });
  const node = group(
    'Engineer skills',
    hint(
      'Apply to the assigned worker only, including an eligible lead working on a card. Individual selections add to the shared skills.',
    ),
    el('strong', { text: 'All engineers' }),
    shared.list,
    el('strong', { text: 'Additional skills by engineer' }),
    individuals,
  );
  function render(agents) {
    const labels = new Map(agents.map(({ id, label }) => [id, label]));
    individuals.replaceChildren();
    for (const id of new Set([...labels.keys(), ...selections.keys()])) {
      const selected = selections.get(id) ?? [];
      const eligible = labels.has(id);
      if (!eligible && !selected.length) continue;
      const name =
        labels.get(id) ??
        `Unavailable (${id}) — remove selections or restore eligibility`;
      const summary = el('summary');
      const describe = () => {
        summary.textContent = `${name} · ${selections.get(id)?.length ?? 0} selected`;
      };
      describe();
      const panel = el('details', {}, summary);
      // Build the library only for expanded workers, not once per room member.
      panel.addEventListener('toggle', () => {
        if (!panel.open || panel.childElementCount > 1) return;
        const editor = checklist(
          eligible ? items : [],
          selected,
          `Skills for ${id}`,
        );
        editor.list.addEventListener('change', () => {
          selections.set(id, editor.read());
          describe();
        });
        panel.append(editor.list);
      });
      individuals.append(panel);
    }
    if (!individuals.childElementCount)
      individuals.append(hint('No eligible workers.'));
  }
  function read() {
    return [[undefined, shared.read()], ...selections].flatMap(
      ([agentId, skillIds]) =>
        skillIds.length
          ? [{ scope: 'assignee', skillIds, ...(agentId ? { agentId } : {}) }]
          : [],
    );
  }
  return { node, render, read };
}

export const settingsSections = [
  { id: 'configuration', label: 'Project rules', layout: 'form-inventory' },
  { id: 'templates', label: 'Shared templates', layout: 'form-inventory' },
  { id: 'reporting', label: 'Reporting', layout: 'form-inventory' },
];
export function mountSettings({
  overflow,
  section,
  primary,
  api,
  confirm,
  sharedActions,
  setDraft,
  navigate,
  projectSkills,
}) {
  if (!settingsSections.some((item) => item.id === section)) return;
  const request = client(api);
  const root = el(
    'section',
    { class: 'setting-section pm-ui pm-settings' },
    styles(),
    el('style', {
      text: `
      .pm-rules > .setting-actions > .danger {margin-inline-end:auto}
      .pm-settings .pm-actions,.pm-settings .setting-actions {gap:var(--settings-control-gap,8px)}
      .pm-settings fieldset {border-inline:0;border-bottom:0;padding-inline:0;min-inline-size:0;border-radius:0}
      .pm-settings fieldset:not(.settings-group) {border:0;padding:0}
      .pm-settings .pm-checks {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr));gap:12px}
      .pm-settings .pm-checks label {min-width:0;overflow-wrap:anywhere;gap:.65rem;margin:0}
      .pm-settings .memory-connection button[aria-pressed] {flex:1 1 140px;min-width:0}
      .pm-settings .memory-connection-list button[aria-pressed] {white-space:normal;overflow-wrap:anywhere;text-align:start;justify-content:flex-start}
      .pm-settings .pm-projects button[aria-pressed] {height:auto;padding-block:.5rem}
      .pm-settings .settings-row:has(> .pm-actions:empty + .settings-status:empty) {display:none}
      .pm-rules .pm-overview,.pm-rules .pm-card-pair {display:grid;gap:var(--settings-field-pair-gap,12px);min-width:0}
      .pm-rules fieldset.settings-group {border:1px solid var(--line);border-radius:.6rem;background:var(--panel);padding:1rem;align-content:start;gap:var(--settings-control-gap,8px)}
      .pm-rules .settings-group > h3 {margin:0 0 .25rem;padding-bottom:.65rem;border-bottom:1px solid var(--line-soft)}
      .pm-settings .pm-membership ul {columns:16rem;padding-inline-start:1.25rem;overflow-wrap:anywhere}
      @container settings-form (min-width:48rem) {
        .pm-rules .pm-overview,.pm-rules .pm-card-pair {grid-template-columns:repeat(2,minmax(0,1fr))}
        .pm-rules .pm-overview > .settings-group:last-child {grid-column:1/-1}
      }
      @container settings-form (min-width:80rem) {
        .pm-rules .pm-overview {grid-template-columns:repeat(3,minmax(0,1fr))}
        .pm-rules .pm-overview > .settings-group:last-child {grid-column:auto}
      }
      .pm-rules .pm-choice > .pm-choice-row {justify-content:flex-start}
      .pm-overview .pm-choice-row > strong {min-inline-size:min(19ch,100%)}
      .pm-rules .pm-checks:not(.pm-days) {grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))}
      .pm-rules .pm-days {display:flex;flex-wrap:wrap;gap:var(--settings-field-pair-gap,12px)}
      .pm-rules .pm-days label {flex-direction:column-reverse;gap:.35rem}
      .pm-rules .pm-radio-group {display:flex;flex-wrap:wrap;gap:.5rem 1rem}
      .pm-model-settings {display:flex;flex-wrap:wrap;align-items:start;gap:var(--settings-field-pair-gap,12px);overflow-wrap:anywhere}
      .pm-model-settings > .field {flex:1 1 15.5rem;min-width:0;margin:0}
      .pm-rules .pm-times {display:grid;gap:var(--settings-field-pair-gap,12px);max-inline-size:22rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr))}
      .pm-rules input[type=time] {color-scheme:dark}
      .pm-settings h2 {overflow-wrap:anywhere}
      .pm-settings [aria-busy=true] {opacity:.7}
    `,
    }),
  );
  const titleNode = el('h2', {
    text: settingsSections.find((item) => item.id === section).label,
    tabindex: '-1',
  });
  root.prepend(titleNode);
  const content = el('div', { class: 'pm-stack' });
  const status = el('p', { role: 'status' });
  const inventory = el('section', { class: 'setting-section settings-stack pm-ui pm-settings' });
  if (overflow) overflow.replace(inventory);
  else root.append(inventory);
  const progress = el('span', {
    class: 'settings-status warn',
    role: 'status',
  });
  root.append(content, status);
  primary.replace(root);
  let state, options, projects, skillItems, skillError;
  let projectId = '',
    view = section === 'configuration' ? 'project' : section,
    templateId,
    duplicateId,
    busy = false;
  const supportsDrafts = [confirm, navigate, setDraft].every(
    (value) => typeof value === 'function',
  );
  const canListSkills = typeof projectSkills?.listSkills === 'function';
  const canUpdateSkills =
    typeof projectSkills?.updateProjectSkills === 'function';
  const transition = (action) => {
    if (!busy && !request.closed)
      navigate(() => {
        if (!busy && !request.closed) action();
      });
  };
  const templates = () => Object.values(state.templates ?? {});
  const show = (next) =>
    transition(() => {
      next();
      feedback(status);
      render();
      titleNode.focus();
    });
  function header(title, ...buttons) {
    titleNode.textContent = title;
    return el('div', { class: 'settings-row' }, actions(...buttons), progress);
  }
  function indicate(dirty) {
    progress.textContent = busy ? 'Working…' : dirty ? 'Unsaved changes' : '';
    inventory.inert = busy;
    content.setAttribute('aria-busy', String(busy));
  }
  async function operator(action, input) {
    const result = await request.request('/operator', {
      action,
      input,
      revision: state.revision,
    });
    if (!request.closed) {
      if (action === 'resetProject') {
        delete state.projects[input.projectId];
        state.revision = result.revision;
      } else state = result.state;
    }
    return result;
  }
  function discard() {
    if (busy || request.closed) return;
    feedback(status);
    render();
  }

  function render() {
    if (view === 'project') renderProject();
    else {
      if (view === 'reporting')
        renderReporting({
          content,
          request,
          agents: options.agents,
          lead: state.projects[projectId]?.rules?.leadAgentId,
          inventory,
          status,
          confirm,
          sharedActions,
          setDraft,
          navigate,
        });
      else {
        renderTemplates();
        if (view === 'template-editor') renderTemplateEditor();
      }
    }
  }

  function defaultProjectId() {
    return projects.size || state.projects['@all'] ? '@all' : Object.keys(state.projects)[0] ?? '';
  }

  function renderProject() {
    const rules = Object.hasOwn(state.projects, projectId)
      ? state.projects[projectId].rules
      : undefined;
    const combined = projectId === '@all';
    const available = combined ? projects.size > 0 : projects.get(projectId);
    const items = [...projects.values()].map(({ id, name }) => ({
      id,
      label: name,
    }));
    if (projects.size || state.projects['@all'])
      items.unshift({ id: '@all', label: 'All Projects' });
    for (const [id, saved] of Object.entries(state.projects)) {
      if (id === '@all') continue;
      if (!projects.has(id))
        items.push({ id, label: `${saved.rules?.name ?? id} (unavailable)` });
    }
    function choose(id) {
      if (id !== projectId && items.some((item) => item.id === id))
        show(() => {
          projectId = id;
        });
    }
    const refresh = button('Refresh', () => transition(() => void load()));
    inventory.replaceChildren(
      el('h2', { text: 'Projects' }),
      actions(refresh),
      el(
        'div',
        { class: 'memory-connection-list pm-projects' },
        ...items.map(({ id, label }) =>
          button(label, () => choose(id), {
            class: id === projectId ? 'primary' : 'secondary',
            'aria-pressed': String(id === projectId),
          }),
        ),
      ),
    );
    const reset = rules
      ? button('Reset project', () => void resetProject(), { class: 'danger' })
      : null;
    const heading = header(
      `${items.find(({ id }) => id === projectId)?.label ?? 'Project'} PM Settings`,
    );
    if (!projectId) {
      content.replaceChildren(
        header('PM Settings'),
        hint('No Core projects are available.'),
      );
      setDraft(null);
      return;
    }
    const lead = catalogChoice(
      'Lead agent',
      options.agents,
      rules?.leadAgentId,
    );
    const leadership = modelSettings('PM leadership', 'Inherit from lead', options.models, rules, { runtimeEffort: true });
    const worker = modelSettings('Engineers', 'Inherit from engineer', options.models, {
      modelConnectionId: rules?.engineerModelConnectionId,
      model: rules?.engineerModel,
      reasoningEffort: rules?.engineerReasoningEffort,
    });
    const rooms = () =>
      options.rooms.filter((room) =>
        room.participantAgentIds.includes(lead.value),
      );
    const channel = catalogChoice('Project room', rooms(), rules?.channelId);
    const honorAssignments = check(rules?.honorTaskAssignments === true);
    const customWorkers = check(Array.isArray(rules?.agentIds));
    const workers = checklist([], rules?.agentIds ?? [], 'Eligible workers');
    const roomMembers = () =>
      options.rooms.find((room) => room.id === channel.value)
        ?.participantAgentIds ?? [];
    const engineers = engineerSkills(
      skillItems ?? [],
      rules?.skillAssignments ?? [],
    );
    function eligibleEngineers() {
      const members = roomMembers();
      const allowed = customWorkers.checked ? workers.read() : members;
      return options.agents.filter(
        ({ id }) => members.includes(id) && allowed.includes(id),
      );
    }
    function renderEngineers() {
      engineers.render(eligibleEngineers());
    }
    workers.list.addEventListener('change', renderEngineers);
    function renderWorkers() {
      renderEngineers();
      workers.list.hidden = !customWorkers.checked;
      workers.list.inert = !customWorkers.checked;
      workers.render(
        options.agents.filter((agent) => roomMembers().includes(agent.id)),
      );
    }
    customWorkers.addEventListener('change', renderWorkers);
    channel.node.addEventListener('change', renderWorkers);
    lead.node.addEventListener('change', () => {
      channel.replaceItems(rooms());
      renderWorkers();
    });
    renderWorkers();

    const mode = radioChoices(
      'Authority mode',
      modes,
      rules?.mode ?? 'queue-only',
    );
    const scope = area(rules?.scope);
    scope.maxLength = 20000;
    const delegated = el(
      'div',
      { class: 'pm-stack' },
      label('Delegated scope', scope),
      hint(
        'Specify what the lead can decide or do and when to ask you.',
      ),
    );
    function updateScope() {
      delegated.hidden = mode.value !== 'delegated';
      scope.required = !delegated.hidden;
      scope.disabled = delegated.hidden;
      scope.setCustomValidity(
        scope.required && scope.value && !scope.value.trim()
          ? 'Enter the delegated scope.'
          : '',
      );
    }
    mode.node.addEventListener('change', updateScope);
    scope.addEventListener('input', updateScope);
    updateScope();

    const instructions = area(rules?.instructions, 4);
    instructions.maxLength = 20000;
    const override = check(rules?.overrideStandingRules === true);
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const timezone = catalogChoice(
      'Time zone (IANA)',
      [
        ...new Set([
          'UTC',
          localZone,
          ...(rules?.timezone ? [rules.timezone] : []),
          ...Intl.supportedValuesOf('timeZone'),
        ]),
      ].map((id) => ({ id, label: id.replaceAll('_', ' ') })),
      rules?.timezone ?? localZone,
    );
    const start = field(rules?.hours?.start ?? '09:00', {
      type: 'time',
      required: '',
    });
    const end = field(rules?.hours?.end ?? '17:00', {
      type: 'time',
      required: '',
    });
    const days = weekdays.map((_, i) =>
      check((rules?.hours?.days ?? [1, 2, 3, 4, 5]).includes(i)),
    );

    const defaultTemplate = catalogChoice(
      'Default task template',
      [
        { id: '', label: 'No default template' },
        ...templates().map((template) => ({
          id: template.id,
          label: template.name,
        })),
      ],
      rules?.defaultTemplateId,
    );
    const nativeSkillsKnown = idList(available?.skillIds);
    const nativeSkills = checklist(
      skillItems ?? [],
      nativeSkillsKnown ? available.skillIds : [],
      'Project skills',
    );
    const managementSkills = checklist(
      skillItems ?? [],
      rules?.managementSkillIds ?? [],
      'Lead-only management skills',
    );
    const nativeEnabled =
      !!available && nativeSkillsKnown && !!skillItems && canUpdateSkills;
    const nativeFields = group(
      'Project skills',
      hint(
        'These are the Core skills associated with this project for project work.',
      ),
      ...(!skillItems
        ? [hint(skillError)]
        : !canUpdateSkills
          ? [
              hint(
                'This Settings host cannot update project skill associations.',
              ),
            ]
          : !nativeSkillsKnown
            ? [
                hint(
                  'Core did not provide this project’s skill associations. Refresh or update the Settings host before editing them.',
                ),
              ]
            : []),
      nativeSkills.list,
    );
    const managementFields = group(
      'Lead-only management skills',
      hint(
        'Use the same skill library to give only the project lead additional guidance for managing this project.',
      ),
      ...(!skillItems ? [hint(skillError)] : []),
      managementSkills.list,
    );
    managementFields.disabled = !skillItems;
    nativeFields.disabled = !nativeEnabled;

    const save = submit('Save changes');
    const revert = button('Discard', discard);
    // Core confirmation isn't exposed in PM state. Never infer it from age.
    const verify = rules ? button('Re-verify project rules', () => void saveEditor(true)) : null;
    const form = el('form', {
      class: 'settings-form pm-stack pm-rules',
      'aria-label': 'PM Settings',
      novalidate: '',
    });
    const fields = el(
      'fieldset',
      { class: 'settings-stack pm-form-fields' },
      el(
        'div',
        { class: 'settings-stack' },
        el(
          'div',
          { class: 'pm-overview' },
          group(
            'Dispatch',
            lead.node,
            channel.node,
            checkbox('Limit dispatch to selected room members', customWorkers),
            workers.list,
            checkbox('Honor Task Assignments', honorAssignments),
            hint('On: only the assigned worker can take or resume a card. Off: the lead chooses. Unassigned cards are open to any eligible worker either way.'),
            mode.node,
            hint('Both modes dispatch approved work. Only delegated leads can make decisions within your scope.'),
            delegated,
          ),
          group(
            'Working hours',
            timezone.node,
            el(
              'div',
              { class: 'pm-checks pm-days', role: 'group', 'aria-label': 'Working days' },
              ...days.map((day, i) => el('label', {}, day, weekdays[i])),
            ),
            el(
              'div',
              { class: 'settings-field-pair pm-times' },
              label('Start', start),
              label('End', end),
            ),
            hint('PM is inactive outside these hours. Clear all days to keep this queue inactive.'),
          ),
          group(
            'Tasks and instructions',
            defaultTemplate.node,
            label('Project instructions (optional)', instructions),
            checkbox(
              combined
                ? 'Override Standing Rules — For All Projects queue work only'
                : 'Override Standing Rules — For Current Project Only',
              override,
            ),
            hint(
              combined
                ? 'Applies to this queue only. Individual project configurations are not replaced.'
                : 'When enabled, these instructions take precedence over conflicting standing rules for this project only.',
            ),
          ),
        ),
        el('div', { class: 'pm-card-pair' }, leadership.node, worker.node),
        combined
          ? managementFields
          : el('div', { class: 'pm-card-pair' }, nativeFields, managementFields),
        engineers.node,
      ),
    );
    // Reset stays available even when the project fields are read-only.
    form.append(fields, el('div', { class: 'setting-actions' }, reset, verify, ...(sharedActions === true ? [] : [revert, save])));
    const readWorker = () => {
      const selection = worker.read();
      return {
        engineerModelConnectionId: selection.modelConnectionId,
        engineerModel: selection.model,
        engineerReasoningEffort: selection.reasoningEffort,
      };
    };
    const read = () => ({
      projectId,
      ...(combined ? { projectIds: [...projects.keys()] } : {}),
      leadAgentId: lead.value,
      honorTaskAssignments: honorAssignments.checked,
      ...leadership.read(),
      ...readWorker(),
      channelId: channel.value,
      ...(customWorkers.checked ? { agentIds: workers.read() } : {}),
      mode: mode.value,
      scope: mode.value === 'delegated' ? scope.value : '',
      instructions: instructions.value,
      overrideStandingRules: override.checked,
      managementSkillIds: managementSkills.read(),
      skillAssignments: engineers.read(),
      defaultTemplateId: defaultTemplate.value || null,
      timezone: timezone.value,
      hours: {
        days: days.flatMap((day, i) => (day.checked ? [i] : [])),
        start: start.value,
        end: end.value,
      },
    });
    // Membership changes enable an explicit save, not a navigation guard.
    const savedIds = new Set(rules?.projectIds);
    let needsConfiguration = !rules || (combined &&
      (savedIds.size !== projects.size || [...projects.keys()].some(id => !savedIds.has(id))));
    let baselineRules = fingerprint(read());
    let baselineSkills = fingerprint(nativeSkills.read());
    const changedRules = () => baselineRules !== fingerprint(read());
    const changedSkills = () =>
      nativeEnabled && baselineSkills !== fingerprint(nativeSkills.read());
    function publish() {
      fields.disabled = busy || !available;
      refresh.disabled = busy;
      const edited = changedRules() || changedSkills();
      indicate(edited);
      if (reset) reset.disabled = busy;
      channel.trigger.disabled = !lead.value;
      revert.disabled = busy || !edited;
      save.disabled = busy || !available || !(needsConfiguration || edited);
      if (verify) verify.disabled = busy || !available || needsConfiguration || edited;
      setDraft({
        dirty: edited,
        busy,
        save: () => saveEditor(),
        discard,
      });
    }
    async function resetProject() {
      if (busy || request.closed || !rules || !content.contains(form)) return;
      const name =
        items.find((item) => item.id === projectId)?.label ?? projectId;
      busy = true;
      publish();
      try {
        const accepted = await confirm({
          title: `Reset PM for ${name}?`,
          message: [
            'Remove this queue, PM settings and delegation. Board projects, cards, history, project skills and shared templates stay intact. PM archives active orders, decision holds and history without resuming them. Saved card answers remain available. This does not stop running agents or cancel operator decisions.',
            combined
              ? 'Individual PM configurations stay intact.'
              : 'The separate All Projects queue is not reset.',
            changedRules() || changedSkills()
              ? 'Unsaved edits will be discarded.'
              : '',
          ]
            .filter(Boolean)
            .join(' '),
          confirmLabel: 'Reset project',
          tone: 'danger',
        });
        if (!accepted || request.closed) return;
        await operator('resetProject', { projectId });
        if (request.closed) return;
        if (!available) projectId = defaultProjectId();
        busy = false;
        render();
        feedback(status, `PM reset for ${name}.`);
        titleNode.focus();
      } catch (error) {
        if (!request.closed) feedback(status, error.message, true);
      } finally {
        busy = false;
        if (!request.closed && content.contains(form)) publish();
      }
    }
    async function saveEditor(reverify = false) {
      if (busy || request.closed || !available || !content.contains(form)) return false;
      const input = read();
      const nextSkills = changedSkills() ? nativeSkills.read() : null;
      const saveRules = changedRules() || reverify || (needsConfiguration && !nextSkills);
      if (!saveRules && !nextSkills) return true;
      let rulesSaved = false;
      if (saveRules) {
        updateScope();
        if (!form.reportValidity()) {
          feedback(
            status,
            'Complete the required PM settings before saving.',
            true,
          );
          return false;
        }
        if (
          !options.agents.some((agent) => agent.id === input.leadAgentId) ||
          !rooms().some((room) => room.id === input.channelId)
        ) {
          feedback(
            status,
            'Choose an available lead and a room they participate in.',
            true,
          );
          (options.agents.some((agent) => agent.id === input.leadAgentId)
            ? channel
            : lead
          ).trigger.focus();
          return false;
        }
        if (
          input.agentIds?.some(
            (id) =>
              !options.agents.some((agent) => agent.id === id) ||
              !roomMembers().includes(id),
          )
        ) {
          feedback(
            status,
            'Remove unavailable workers or choose a room they participate in.',
            true,
          );
          return false;
        }
        const eligibleIds = new Set(eligibleEngineers().map(({ id }) => id));
        if (
          input.skillAssignments.some(
            ({ agentId }) => agentId && !eligibleIds.has(agentId),
          )
        ) {
          feedback(
            status,
            'Remove skills for unavailable engineers or restore their eligibility.',
            true,
          );
          return false;
        }
        if (input.hours.start === input.hours.end) {
          feedback(status, 'Choose different start and end times.', true);
          return false;
        }
      }
      busy = true;
      publish();
      feedback(status, 'Saving…');
      try {
        if (saveRules) {
          await operator('configure', input);
          if (request.closed) return false;
          rulesSaved = true;
          needsConfiguration = false;
          baselineRules = fingerprint(input);
        }
        if (nextSkills) {
          await projectSkills.updateProjectSkills(input.projectId, nextSkills);
          if (request.closed) return false;
          available.skillIds = nextSkills;
          baselineSkills = fingerprint(nextSkills);
        }
        busy = false;
        render();
        feedback(
          status,
          saveRules ? 'PM settings saved.' : 'Project skills saved.',
        );
        return true;
      } catch (error) {
        if (!request.closed) {
          busy = false;
          feedback(
            status,
            rulesSaved
              ? `PM settings saved, but project skills could not be saved: ${error.message}`
              : error.message,
            true,
          );
          publish();
        }
        return false;
      }
    }
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (sharedActions !== true) void saveEditor();
    });
    form.addEventListener('input', publish);
    form.addEventListener('change', publish);
    content.replaceChildren(
      heading,
      ...(combined
        ? [
            el(
              'details',
              { class: 'pm-membership' },
              el('summary', { text: `Queue coverage · ${projects.size} current ${projects.size === 1 ? 'project' : 'projects'}` }),
              el('ul', {}, ...[...projects.values()].map(({ name }) => el('li', { text: name }))),
              hint('Each card keeps its project’s skills, paths and requirements. Manage project skills in individual project settings.'),
            ),
            hint('Saving does not queue cards. Save again to include new projects.'),
          ]
        : []),
      ...(!available
        ? [
            hint(
              'This Core project is unavailable. Saved settings are read-only.',
            ),
          ]
        : []),
      form,
    );
    publish();
  }

  function openTemplate(id = undefined, duplicate = undefined) {
    show(() => {
      view = 'template-editor';
      templateId = id;
      duplicateId = duplicate;
    });
  }
  function renderTemplates() {
    setDraft(null);
    indicate(false);
    const library = templates();
    const rows = library.map((t) => {
      const selected = view === 'template-editor' && templateId === t.id;
      return el(
        'div',
        { class: 'memory-connection' },
        button(
          t.name,
          () => {
            if (!selected) openTemplate(t.id);
          },
          {
            class: selected ? 'primary' : 'secondary',
            'aria-pressed': String(selected),
            'aria-label': `Edit ${t.name}`,
          },
        ),
        el(
          'div',
          { class: 'memory-connection-actions' },
          button('Duplicate', () => openTemplate(undefined, t.id), {
            'aria-label': `Duplicate ${t.name}`,
          }),
        ),
      );
    });
    inventory.replaceChildren(
      el('h2', { text: 'Shared templates' }),
      actions(button('New template', () => openTemplate())),
      rows.length
        ? el('div', { class: 'memory-connection-list' }, ...rows)
        : hint('No shared templates yet.'),
    );
    content.replaceChildren(
      header('Task questionnaire'),
      hint('Choose a template to edit or create a new one.'),
    );
  }

  function renderTemplateEditor() {
    const from = templates().find(
      (template) => template.id === (templateId ?? duplicateId),
    );
    const name = field(
      duplicateId && from
        ? `${from.name.slice(0, 233)} (copy)`
        : (from?.name ?? ''),
      { required: '', maxlength: '240' },
    );
    const questionList = el('div', { class: 'pm-stack' });
    const questions = new Map();
    const save = submit('Save changes');
    const revert = button('Discard', discardTemplate);
    const back = button('Back to shared templates', () =>
      show(() => {
        view = 'templates';
      }),
    );
    const fields = el(
      'fieldset',
      { class: 'settings-stack pm-form-fields' },
      label('Template name', name),
      hint(
        'Edits apply everywhere this template is used. Rewording a question keeps its ID.',
      ),
      questionList,
      actions(
        button('Add question', () => {
          addQuestion({
            id: `q-${globalThis.crypto.getRandomValues(new Uint32Array(4)).join('-')}`,
            label: '',
            requirement: 'optional',
          }).focus();
          publish();
        }),
        ...(sharedActions === true ? [] : [revert, save]),
      ),
    );
    const form = el(
      'form',
      { class: 'settings-form pm-stack', 'aria-label': 'Shared template' },
      fields,
    );
    function addQuestion(question) {
      const prompt = field(question.label, { required: '', maxlength: '500' });
      const requirement = radioChoices(
        'Requirement',
        requirements,
        question.requirement,
      );
      const remove = button('Remove question', () => {
        questions.delete(question.id);
        row.remove();
        publish();
      });
      const row = group(
        'Task question',
        el(
          'div',
          { class: 'pm-grid' },
          label('Question', prompt),
          requirement.node,
        ),
        actions(remove),
      );
      questions.set(question.id, { prompt, requirement });
      questionList.append(row);
      return prompt;
    }
    for (const question of from?.questions ?? []) addQuestion(question);
    const read = () => ({
      ...(templateId ? { id: templateId } : {}),
      name: name.value,
      questions: [...questions].map(([id, { prompt, requirement }]) => ({
        id,
        label: prompt.value,
        requirement: requirement.value,
      })),
    });
    const baseline = fingerprint(read());
    const dirty = () => !!duplicateId || fingerprint(read()) !== baseline;
    function discardTemplate() {
      if (busy || request.closed || !content.contains(form)) return;
      if (duplicateId) view = 'templates';
      discard();
    }
    function publish() {
      indicate(dirty());
      fields.disabled = back.disabled = busy;
      save.disabled = revert.disabled = busy || !dirty();
      setDraft({
        dirty: dirty(),
        busy,
        save: saveEditor,
        discard: discardTemplate,
      });
    }
    async function saveEditor() {
      if (busy || request.closed || !content.contains(form)) return false;
      if (!dirty()) return true;
      const input = read();
      if (
        !form.reportValidity() ||
        !input.name.trim() ||
        input.questions.some((q) => !q.label.trim())
      ) {
        feedback(
          status,
          'Enter a template name and text for every question.',
          true,
        );
        return false;
      }
      busy = true;
      publish();
      feedback(status, 'Saving…');
      try {
        await operator('saveTemplate', input);
        if (request.closed) return false;
        busy = false;
        view = 'templates';
        render();
        feedback(status, 'Shared template saved.');
        titleNode.focus();
        return true;
      } catch (error) {
        if (!request.closed) {
          busy = false;
          feedback(status, error.message, true);
          publish();
        }
        return false;
      }
    }
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (sharedActions !== true) void saveEditor();
    });
    form.addEventListener('input', publish);
    form.addEventListener('change', publish);
    content.replaceChildren(
      header(
        templateId
          ? 'Edit template'
          : duplicateId
            ? 'Duplicate template'
            : 'New template',
        back,
      ),
      form,
    );
    publish();
  }

  async function loadSkills() {
    if (!canListSkills)
      return {
        error: 'The shared skill library is unavailable in this Settings host.',
      };
    try {
      const rows = await projectSkills.listSkills();
      if (
        !Array.isArray(rows) ||
        rows.some(
          (row) =>
            !row || typeof row.id !== 'string' || typeof row.name !== 'string',
        )
      )
        throw new Error('Invalid skill library.');
      return { items: rows.map(({ id, name }) => ({ id, label: name })) };
    } catch (error) {
      return {
        error: `Could not load the shared skill library: ${error.message}`,
      };
    }
  }
  async function load() {
    if (busy || request.closed) return;
    busy = true;
    inventory.replaceChildren();
    content.replaceChildren();
    setDraft(null);
    feedback(status, 'Loading PM settings…');
    try {
      const [result, inventory, library] = await Promise.all([
        request.request('/state'),
        request.request('/options'),
        loadSkills(),
      ]);
      if (request.closed) return;
      if (
        !['projects', 'agents', 'rooms'].every((key) =>
          Array.isArray(inventory[key]),
        ) ||
        inventory.rooms.some((room) => !Array.isArray(room.participantAgentIds))
      )
        throw new Error('Project selector options are unavailable.');
      state = result.state;
      options = inventory;
      skillItems = library.items;
      skillError = library.error;
      const coreProjects =
        result.coreProjects ?? state.coreProjects ?? inventory.projects;
      projects = new Map(
        (Array.isArray(coreProjects)
          ? coreProjects
          : Object.values(coreProjects)
        ).map((project) => [
          project.id,
          { ...project, name: project.name ?? project.label ?? project.id },
        ]),
      );
      if (!projects.has(projectId) && !Object.hasOwn(state.projects, projectId))
        projectId = defaultProjectId();
      feedback(status);
      busy = false;
      render();
    } catch (error) {
      if (request.closed) return;
      busy = false;
      feedback(status, error.message, true);
      content.replaceChildren(actions(button('Retry', () => void load())));
    }
  }
  if (supportsDrafts) void load();
  else {
    feedback(
      status,
      'PM Settings require Burrow’s guarded Settings workspace.',
      true,
    );
  }
  return () => {
    request.close();
    if (supportsDrafts) setDraft(null);
    inventory.remove();
    root.remove();
  };
}
