import {
  area,
  button,
  catalogChoice,
  check,
  el,
  feedback,
  field,
  label,
} from './common.js';

export function renderReporting({
  content,
  request,
  agents,
  lead,
  status,
  confirm,
  sharedActions,
  setDraft,
  navigate,
  inventory,
}) {
  const actions = (...nodes) => el('div', { class: 'pm-actions' }, ...nodes);
  const hint = (text) => el('p', { class: 'settings-help', text });
  const panel = el('div', { class: 'settings-stack' });

  content.replaceChildren(
    hint(
      'Reports run independently of project hours and dispatch. They grant no management authority. Run now uses the saved prompt, even when paused.',
    ),
    panel,
  );
  let busy = false,
    timezone,
    reports;
  const live = () => !request.closed && content.contains(panel);
  const post = (body) => request.request('/reports', body);
  function lock(value) {
    busy = value;
    inventory.inert = value;
    panel.setAttribute('aria-busy', String(value));
    panel.inert = value;
    setDraft(
      value
        ? {
            dirty: false,
            busy: true,
            save: async () => false,
            discard: () => {},
          }
        : null,
    );
  }
  async function load(note = '') {
    if (!live() || busy) return;
    lock(true);
    feedback(status, note || 'Loading reports…');
    try {
      const data = await request.request('/reports');
      if (!live()) return;
      timezone = data.timezone;
      reports = data.reports;
      list(note);
    } catch (e) {
      if (live()) {
        panel.replaceChildren(button('Retry', () => load()));
        feedback(status, [note, e.message].filter(Boolean).join(' '), true);
      }
      if (live()) lock(false);
    }
  }
  function formatNext(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return 'Unavailable';
    return date.toLocaleString();
  }
  // Return to the accepted list without starting a second busy scope inside
  // the host's Save/Discard guard. Mutations return the full report summary.
  function list(note = '', selected = reports[0]) {
    const rows = reports.map((r) =>
      el(
        'div',
        { class: 'memory-connection' },
        button(
          r.name,
          () => {
            if (busy || (r === selected && !panel.querySelector('form')))
              return;
            navigate(() => {
              if (live())
                list(
                  '',
                  reports.find((item) => item.id === r.id),
                );
            });
          },
          {
            class: r === selected ? 'primary' : 'secondary',
            'aria-pressed': String(r === selected),
          },
        ),
      ),
    );
    inventory.replaceChildren(
      el('h2', { text: 'Reports' }),
      actions(
        button('New report', () => navigate(() => editor())),
        button('Refresh', () => navigate(() => load())),
      ),
      el('div', { class: 'memory-connection-list' }, ...rows),
    );
    const cards = (selected ? [selected] : []).map((r) => {
      const who = agents.find((a) => a.id === r.agentId)?.label ?? r.agentId;
      const next =
        r.enabled && r.nextRunAt ? ` · Next: ${formatNext(r.nextRunAt)}` : '';
      return el(
        'section',
        { class: 'settings-group settings-stack' },
        el('h3', { text: r.name }),
        hint(
          `${who} → ${r.sessionId} · ${r.enabled ? 'Enabled' : 'Paused'} · ${r.cron} (${timezone})${next}${r.lastStatus ? ' · Last: ' + r.lastStatus : ''}`,
        ),
        actions(
          button('Run now', () => act('run', r)),
          button('Edit', () => editor(r)),
          button(r.enabled ? 'Pause' : 'Enable', () =>
            act(r.enabled ? 'pause' : 'enable', r),
          ),
          button('Delete', () => act('delete', r), { class: 'danger' }),
        ),
      );
    });
    panel.replaceChildren(...cards);
    if (!cards.length) panel.append(hint('No reports configured.'));
    feedback(status, note);
    lock(false);
  }
  async function act(action, { id, revision, name }) {
    if (busy || !live()) return;
    lock(true);
    try {
      if (
        action === 'delete' &&
        !(await confirm({
          title: `Delete ${name}?`,
          message:
            'Remove this report schedule. Existing chat messages stay in the session.',
          confirmLabel: 'Delete report',
          tone: 'danger',
        }))
      )
        return;
      if (!live()) return;
      feedback(status, `Applying ${action} to ${name}…`);
      await post({ action, id, revision });
    } catch (e) {
      if (live()) feedback(status, e.message, true);
      return;
    } finally {
      if (live()) lock(false);
    }
    await load(
      action === 'run'
        ? 'Report dispatched. Check the selected session for the response.'
        : 'Report settings updated.',
    );
  }
  function editor(r = {}) {
    if (busy || !live()) return;
    feedback(status);
    const name = field(r.name, { required: '', maxlength: 160 });
    const agent = catalogChoice('Reporting agent', agents, r.agentId ?? lead);
    const destination = el('div');
    const cron = field(r.cron ?? '0 8 * * 1-5', { required: '' });
    const prompt = area(
      r.prompt ??
        'Summarize project progress, blockers, and decisions needing my attention.',
      5,
    );
    prompt.required = true;
    prompt.style.fontWeight = '400';
    const enabled = check(r.enabled);
    const save = el('button', {
      type: 'submit',
      class: 'primary',
      text: 'Save changes',
    });
    const progress = el('span', { class: 'settings-status', role: 'status' });
    function discard() {
      if (active() && !busy) list();
    }
    const revert = button('Discard', discard);
    const cancel = button('Back to reports', () => navigate(discard));
    const form = el(
      'form',
      { class: 'settings-form settings-stack' },
      el('h3', { text: r.id ? 'Edit report' : 'New report' }),
      label('Report name', name),
      agent.node,
      destination,
      label(`Schedule · cron (${timezone})`, cron),
      hint(
        'Minute, hour, day, month, weekday. Example: 0 8 * * 1-5 runs weekdays at 8 AM.',
      ),
      label('Report prompt', prompt),
      el(
        'label',
        { class: 'settings-checkbox-row' },
        enabled,
        el('span', { text: 'Enable scheduled reports' }),
      ),
      actions(...(sharedActions === true ? [] : [save, revert]), cancel, progress),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (sharedActions !== true) void saveEditor();
    });
    inventory
      .querySelectorAll('.memory-connection-select')
      .forEach((node, i) =>
        node.setAttribute('aria-pressed', String(reports[i] === r)),
      );
    panel.replaceChildren(form);
    const active = () => live() && panel.contains(form);
    let target,
      sessionId = r.sessionId ?? 'default',
      generation = 0;
    const read = () => ({
      name: name.value,
      agentId: agent.value,
      sessionId,
      cron: cron.value,
      prompt: prompt.value,
      enabled: enabled.checked,
    });
    let initial = JSON.stringify(read());
    function publish() {
      if (!active()) return;
      const dirty = initial !== JSON.stringify(read());
      form.inert = busy;
      form.setAttribute('aria-busy', String(busy));
      inventory.inert = busy;
      revert.disabled = busy || !dirty;
      save.disabled = busy || !target || !dirty;
      save.textContent = busy ? 'Saving…' : 'Save changes';
      progress.textContent = busy
        ? 'Saving report…'
        : dirty
          ? 'Unsaved changes'
          : '';
      setDraft({ busy, dirty, save: saveEditor, discard });
    }
    async function choices() {
      const seq = ++generation;
      target = null;
      destination.replaceChildren(
        hint(
          agent.value
            ? 'Loading sessions…'
            : 'Choose an agent to see sessions.',
        ),
      );
      publish();
      if (!agent.value) return;
      try {
        const { sessions } = await post({
          action: 'sessions',
          agentId: agent.value,
        });
        if (!active() || seq !== generation) return;
        target = catalogChoice('Report session', sessions, sessionId);
        target.node.addEventListener('change', () => {
          sessionId = target.value;
          publish();
        });
        destination.replaceChildren(target.node);
        publish();
      } catch (e) {
        if (active() && seq === generation)
          destination.replaceChildren(
            hint(e.message),
            button('Retry', choices),
          );
      }
    }
    agent.node.addEventListener('change', () => {
      sessionId = '';
      void choices();
    });
    form.addEventListener('input', publish);
    form.addEventListener('change', publish);
    async function saveEditor() {
      if (!active() || busy || initial === JSON.stringify(read())) return false;
      if (!form.reportValidity() || !target || !sessionId) {
        feedback(
          status,
          'Complete the report fields and choose a session.',
          true,
        );
        return false;
      }
      const submitted = read();
      busy = true;
      feedback(status);
      publish();
      try {
        const { report } = await post({
          action: r.id ? 'update' : 'create',
          id: r.id,
          revision: r.revision,
          ...submitted,
        });
        if (!active()) return false;
        reports = r.id
          ? reports.map((item) => (item.id === r.id ? report : item))
          : [...reports, report];
        r = report;
        initial = JSON.stringify(submitted);
      } catch (e) {
        if (active()) {
          busy = false;
          publish();
          feedback(status, e.message, true);
        }
        return false;
      }
      busy = false;
      if (initial !== JSON.stringify(read())) {
        publish();
        feedback(status, 'Report saved. Newer changes are unsaved.');
        return false;
      }
      list('Report saved.', r);
      return true;
    }
    void choices();
    name.focus();
  }
  void load();
}
