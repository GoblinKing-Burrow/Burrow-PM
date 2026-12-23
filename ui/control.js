import { button, client, el, feedback, section, styles } from './common.js';

export { mountTaskEditor } from './taskEditor.js';
export const supportsAllProjectsSelection = true;

const allProjects = { id: '@all', name: 'All Projects' };
const activeOrders = (p) => p.activeOrders ?? (p.active ? [p.active] : []);
const orderOf = (project) => project.draft ?? project.queue;
const sameOrder = (left, right) =>
  left.length === right.length && left.every((id, i) => id === right[i]);
const projectIn = (state, id) =>
  state && Object.hasOwn(state.projects, id) ? state.projects[id] : null;
const tasksIn = (project) =>
  new Map(
    (project.snapshot?.tasks ?? [])
      .filter((task) => !task.archived)
      .map((task) => [task.id, task]),
  );
const textStatus = (value) =>
  String(value ?? 'Unknown')
    .replaceAll('_', ' ')
    .replace(/^./, (letter) => letter.toUpperCase());

export function mountTaskBoardSelection({
  root,
  api,
  project: selectedProject,
  setEligibleTaskIds,
  setTaskBadge,
  clearSelection,
}) {
  const remote = client(api);
  const project = selectedProject?.id ? selectedProject : allProjects;
  const bar = el('div', { class: 'pm-ui pm-board-actions' }, styles());
  const status = el('p', { role: 'status', class: 'settings-help' });
  const action = button('Queue in PM', enqueue, { class: 'secondary' });
  bar.append(action, status);
  root.replaceChildren(bar);
  let state,
    eligible = [],
    selected = [],
    pending = false;
  action.hidden = true;

  function publish() {
    const current = projectIn(state, project.id);
    const staged = new Set(
      current
        ? [
            ...(current.managedElsewhere ?? []),
            ...current.queue,
            ...orderOf(current),
            ...activeOrders(current).map((a) => a.taskId),
          ]
        : [],
    );
    eligible = current
      ? [...tasksIn(current).values()]
          .filter(
            (task) =>
              ['backlog', 'todo', 'in_progress'].includes(task.status) &&
              !staged.has(task.id),
          )
          .map((task) => task.id)
      : [];
    setTaskBadge([...staged], 'PM queue');
    setEligibleTaskIds(eligible);
    update(selected);
  }
  function update(ids) {
    selected = ids.filter((id) => eligible.includes(id));
    action.hidden = selected.length === 0;
    action.disabled = pending;
    action.textContent = selected.length
      ? `Queue in PM (${selected.length})`
      : 'Queue in PM';
  }
  async function enqueue() {
    if (pending || !selected.length) return;
    pending = true;
    update(selected);
    feedback(status);
    try {
      const result = await remote.request('/operator', {
        action: 'enqueue',
        input: { projectId: project.id, taskIds: selected },
        revision: state.revision,
      });
      if (remote.closed) return;
      state = result.state;
      clearSelection();
      publish();
      feedback(status, 'Added to the PM draft. Nothing was started.');
    } catch (error) {
      if (!remote.closed) feedback(status, error.message, true);
    } finally {
      pending = false;
      if (!remote.closed) update(selected);
    }
  }
  void remote.request('/state').then(
    ({ state: loaded }) => {
      if (!remote.closed) {
        state = loaded;
        publish();
      }
    },
    (error) => {
      if (!remote.closed) feedback(status, error.message, true);
    },
  );
  return {
    update,
    unmount() {
      remote.close();
      bar.remove();
    },
  };
}

export function mountControl({ root, api, taskBoard }) {
  const remote = client(api);
  const project =
    taskBoard && !taskBoard.project?.id ? allProjects : taskBoard?.project;
  const combined = project?.id === allProjects.id;
  const display = (task) =>
    combined
      ? `${roster?.projects?.find((p) => p.id === task.projectId)?.label ?? task.projectId} · ${task.title}`
      : task.title;
  const workspace = el('div', { class: 'pm-ui pm-workspace' }, styles());
  const status = el('p', { role: 'status' });
  const content = el('div', { class: 'pm-stack' });
  workspace.append(status, content);
  root.replaceChildren(workspace);
  let state,
    roster,
    busy = false,
    dragging;
  const boardButton = () =>
    taskBoard?.showBoard ? button('Open Board', taskBoard.showBoard) : null;
  const taskLink = (task) => {
    const link = el('a', {
      text: display(task),
      href: taskBoard.taskHref(task.id),
    });
    link.addEventListener('click', (event) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      event.preventDefault();
      taskBoard.openTask(task.id);
    });
    return link;
  };
  function lock(value) {
    busy = value;
    content.toggleAttribute('inert', value);
    content.setAttribute('aria-busy', String(value));
  }
  async function mutate(action, input = {}, focusKey, fallbackKey) {
    if (busy) return;
    lock(true);
    feedback(status, 'Saving…');
    try {
      const result = await remote.request('/operator', {
        action,
        input: { ...input, projectId: project.id },
        revision: state.revision,
      });
      if (remote.closed) return;
      state = result.state;
      render();
      feedback(
        status,
        {
          queue: 'Queue approved.',
          approve: 'Withdrawal approved. The lead can now withdraw this order.',
          draft: 'Draft saved.',
          enqueue:
            'To Dos added to the draft. Review the order before approving.',
          requestRecommendation: 'Recommendation requested.',
          pause: 'Dispatch paused.',
          resume: 'Dispatch resumed.',
        }[action],
      );
    } catch (error) {
      if (!remote.closed) feedback(status, error.message, true);
    } finally {
      if (!remote.closed) {
        lock(false);
        const buttons = [...content.querySelectorAll('[data-focus]')];
        (
          buttons.find(
            (node) => node.dataset.focus === focusKey && !node.disabled,
          ) ??
          buttons.find(
            (node) => node.dataset.focus === fallbackKey && !node.disabled,
          ) ??
          content.querySelector('[data-focus="refresh"]')
        )?.focus();
      }
    }
  }
  async function load() {
    if (busy || !project) return;
    lock(true);
    feedback(status, 'Loading PM…');
    try {
      const [result, inventory] = await Promise.all([
        remote.request('/state'),
        remote.request('/options').catch(() => null),
      ]);
      if (remote.closed) return;
      state = result.state;
      roster = inventory;
      render();
      feedback(status);
    } catch (error) {
      if (!remote.closed) {
        feedback(status, error.message, true);
        if (!state) content.replaceChildren(button('Retry', load));
      }
    } finally {
      if (!remote.closed) lock(false);
    }
  }
  function render() {
    const p = projectIn(state, project.id);
    let warning;
    const head = el(
      'header',
      { class: 'pm-task-row' },
      el('h2', { text: project.name }),
      el(
        'div',
        { class: 'pm-actions' },
        boardButton(),
        button('Refresh', load, { 'data-focus': 'refresh' }),
      ),
    );
    if (!p) {
      content.replaceChildren(
        head,
        el('p', {
          class: 'pm-muted',
          text: combined
            ? 'Choose All Projects in Settings → Projeckt MisManagement to set up a shared queue.'
            : 'Configure this project in Settings → Projeckt MisManagement.',
        }),
      );
      return;
    }
    if (p.boardError) {
      content.replaceChildren(
        head,
        el('p', {
          role: 'alert',
          text: 'Task Board unavailable. Refresh to try again.',
        }),
      );
      return;
    }
    const tasks = tasksIn(p);
    const order = orderOf(p);
    const approved = new Set(p.queue);
    const activeOrdersHere = activeOrders(p);
    const activeIds = new Set(activeOrdersHere.map((a) => a.taskId));
    const title = (id) =>
      tasks.has(id) ? display(tasks.get(id)) : `Unavailable task (${id})`;
    const linkFor = (id) =>
      tasks.has(id) ? taskLink(tasks.get(id)) : title(id);
    const waitingOn = (task) =>
      task?.prerequisiteTaskId &&
      tasks.get(task.prerequisiteTaskId)?.status !== 'done'
        ? title(task.prerequisiteTaskId)
        : '';
    const openDecision = (id) => {
      const decision = p.decisions?.[id];
      return (
        decision && !(decision.status === 'answered' && decision.answer != null)
      );
    };
    const runnable = (task) => {
      if (!task || waitingOn(task) || openDecision(task.id)) return false;
      const prior = p.decisions?.[task.id]?.resumeActive;
      return prior
        ? task.status === 'in_progress' &&
            task.assignedAgentId === prior.agentId
        : ['backlog', 'todo', 'in_progress'].includes(task.status);
    };
    const blocked = order.filter(
      (id) => !activeIds.has(id) && waitingOn(tasks.get(id)),
    );
    const honor = p.rules.honorTaskAssignments === true;
    const owner = (task) => task.assignedAgentId ? `Assigned to @${task.assignedAgentId}` : 'Unassigned';
    const next = p.queue.find(
      (id) => !activeIds.has(id) && runnable(tasks.get(id)),
    );
    const tracked = new Set([
      ...order,
      ...p.queue,
      ...activeIds,
      ...(p.managedElsewhere ?? []),
    ]);
    if (combined) {
      const count = [...tasks.values()].filter(
        (t) =>
          t.status === 'todo' &&
          !order.includes(t.id) &&
          !p.managedElsewhere?.includes(t.id),
      ).length;
      const missing =
        roster?.projects?.filter(
          (row) => !p.rules.projectIds.includes(row.id),
        ) ?? [];
      if (missing.length)
        warning = el('p', {
          role: 'status',
          text: `Save All Projects settings again to include: ${missing.map((row) => row.label).join(', ')}.`,
        });
      const add = button(
        `Add all To Dos (${count})`,
        () => void mutate('enqueue', { selection: 'all_todos' }, 'add'),
        { 'data-focus': 'add' },
      );
      add.disabled = !count || !p.snapshot;
      head.querySelector('.pm-actions').prepend(add);
    }
    const unqueued = [...tasks.values()].filter(
      (t) => t.status === 'in_progress' && !tracked.has(t.id),
    );
    const attention = [
      ...new Set([
        ...Object.keys(p.decisions ?? {}).filter(openDecision),
        ...[...tasks.values()]
          .filter(
            (task) =>
              task.status === 'review' &&
              (tracked.has(task.id) || task.metadata?.burrowPm?.handoff),
          )
          .map((task) => task.id),
      ]),
    ];
    const queue = section('Dispatch queue');
    const summary = el(
      'dl',
      { class: 'pm-plan-summary pm-panel' },
      ...[
        [
          'Lead',
          roster?.agents?.find((agent) => agent.id === p.rules.leadAgentId)
            ?.label ??
            p.rules.leadAgentId ??
            'Not assigned',
        ],
        ['Task assignments', honor ? 'Honor assignments' : 'Lead chooses'],
        [
          'Working hours',
          p.rules.hours
            ? `${p.rules.hours.start}–${p.rules.hours.end} · ${p.rules.timezone}`
            : 'Not configured',
        ],
        [
          'Plan status',
          p.rules.leadAgentId === null ? 'Inactive — select a lead in PM Settings' : p.paused
            ? 'Paused'
            : p.inHours === false
              ? 'Outside working hours'
              : p.draft != null
                ? 'Draft awaiting approval'
                : activeIds.size
                  ? 'Active'
                  : p.queue.length
                    ? 'Approved'
                    : 'No approved work',
        ],
        [
          'Room',
          roster?.rooms?.find((room) => room.id === p.rules.channelId)?.label ??
            'Not available',
        ],
      ].map(([label, value]) =>
        el('div', {}, el('dt', { text: label }), el('dd', { text: value })),
      ),
    );
    function saveDraft(taskIds, focusKey, fallbackKey) {
      return mutate('draft', { taskIds }, focusKey, fallbackKey);
    }
    const list = el(
      'ol',
      { class: 'pm-dispatch-list', 'aria-label': 'Dispatch order' },
      ...order.map((id, i) => {
        const task = tasks.get(id);
        const waiting = waitingOn(task);
        const active = activeIds.has(id);
        const movable = (offset) =>
          !active &&
          i + offset >= 0 &&
          i + offset < order.length &&
          !activeIds.has(order[i + offset]);
        const swap = (offset) => {
          if (!movable(offset)) return;
          const changed = [...order];
          [changed[i], changed[i + offset]] = [changed[i + offset], changed[i]];
          void saveDraft(changed, `${id}:${offset}`, `${id}:${-offset}`);
        };
        const row = el(
          'li',
          { class: 'pm-queue-row' + (active ? ' pm-active-row' : '') },
          el(
            'div',
            { class: 'pm-stack' },
            linkFor(id),
            honor && task ? el('small', { text: owner(task) }) : null,
            el('small', {
              class: 'pm-muted',
              text: active
                ? 'Active · order locked'
                : !approved.has(id)
                  ? 'Awaiting approval'
                  : waiting
                    ? `Waiting on ${waiting}`
                    : textStatus(task?.status),
            }),
          ),
          !active
            ? el(
                'div',
                { class: 'pm-actions' },
                ...[-1, 1].map((offset) =>
                  button(offset < 0 ? '↑' : '↓', () => swap(offset), {
                    'aria-label': `Move ${title(id)} ${offset < 0 ? 'up' : 'down'}`,
                    'data-focus': `${id}:${offset}`,
                    ...(!movable(offset) && { disabled: '' }),
                  }),
                ),
                button(
                  'Remove',
                  () =>
                    void saveDraft(
                      order.filter((item) => item !== id),
                      'approve',
                    ),
                  { 'aria-label': `Remove ${title(id)} from draft` },
                ),
              )
            : null,
        );
        if (!active) {
          row.draggable = true;
          row.addEventListener('dragstart', (event) => {
            dragging = id;
            event.dataTransfer?.setData('text/plain', '');
          });
          row.addEventListener('dragend', () => {
            dragging = undefined;
          });
          row.addEventListener('dragover', (event) => {
            if (dragging && dragging !== id) event.preventDefault();
          });
          row.addEventListener('drop', (event) => {
            event.preventDefault();
            const old = order.indexOf(dragging);
            if (
              old < 0 ||
              old === i ||
              order
                .slice(Math.min(old, i), Math.max(old, i) + 1)
                .some((key) => activeIds.has(key))
            )
              return;
            const changed = [...order];
            changed.splice(old, 1);
            changed.splice(i, 0, dragging);
            dragging = undefined;
            void saveDraft(changed, `${id}:-1`);
          });
        }
        return row;
      }),
    );
    const proposal = p.recommendation?.taskIds;
    const applicable =
      Array.isArray(proposal) &&
      proposal.length === order.length &&
      new Set(proposal).size === proposal.length &&
      proposal.every((id) => order.includes(id)) &&
      [...activeIds].every(
        (id) => proposal.indexOf(id) === order.indexOf(id),
      ) &&
      !sameOrder(proposal, order);
    queue.append(
      ...[
        el(
          'div',
          { class: 'pm-actions' },
          button(
            'Approve queue',
            () => void mutate('queue', { taskIds: order }, 'approve'),
            {
              class: 'primary',
              'data-focus': 'approve',
              ...(!p.snapshot || p.draft == null || sameOrder(p.queue, order)
                ? { disabled: '' }
                : {}),
            },
          ),
          button(
            'Recommend order',
            () =>
              void mutate(
                'requestRecommendation',
                { taskIds: order },
                'recommend',
              ),
            {
              'data-focus': 'recommend',
              ...(order.length < 2 || p.requestedOrder ? { disabled: '' } : {}),
            },
          ),
          button(
            p.paused ? 'Resume dispatch' : 'Pause dispatch',
            () => void mutate(p.paused ? 'resume' : 'pause', {}, 'pause'),
            { 'data-focus': 'pause' },
          ),
        ),
        order.length
          ? list
          : el('p', {
              class: 'pm-muted',
              text: 'No work in the PM queue. Queue cards from Board.',
            }),
        p.draft != null
          ? el('p', {
              class: 'pm-muted',
              text: 'Draft changes do not replace the approved queue until you approve.',
            })
          : null,
        p.requestedOrder
          ? el('p', {
              class: 'pm-muted',
              text: 'Waiting for a recommendation.',
            })
          : null,
        p.recommendation
          ? el(
              'details',
              {},
              el('summary', { text: 'Lead recommendation' }),
              el('p', { text: p.recommendation.rationale }),
              el(
                'ol',
                {},
                ...(proposal ?? []).map((id) => el('li', { text: title(id) })),
              ),
              applicable
                ? button(
                    'Use recommendation as draft',
                    () => void saveDraft(proposal, 'approve'),
                  )
                : null,
            )
          : null,
      ].filter(Boolean),
    );
    const lane = (name, ...body) =>
      el('div', { class: 'pm-signal' }, el('strong', { text: name }), ...body);
    function withdrawal({ id, taskId }) {
      const approval = p.approvals?.[`withdraw:${taskId}`];
      if (id && approval?.activeId === id)
        return el('p', { text: `Withdrawal approved: ${approval.reason}` });
      const reason = el('textarea', {
        rows: '2',
        'aria-label': `Withdrawal reason for ${title(taskId)}`,
        placeholder: 'Withdrawal reason',
      });
      const approve = button('Approve withdrawal', () => {
        if (!reason.value.trim()) return reason.focus();
        void mutate('approve', { taskId, kind: 'withdraw', reason: reason.value.trim() });
      });
      approve.disabled = true;
      reason.addEventListener('input', () => { approve.disabled = !reason.value.trim(); });
      return el('details', {}, el('summary', { text: 'Withdrawal' }),
        el('div', { class: 'pm-stack' },
          'Allow the lead to release this order. This does not stop a run or change the card.',
          reason, approve));
    }
    const side = section(
      'At a glance',
      lane(
        'Active',
        activeIds.size
          ? el(
              'ul',
              {},
              ...activeOrdersHere.map(({ id, taskId, agentId, phase }) =>
                el(
                  'li',
                  {},
                  linkFor(taskId),
                  agentId ? ` · @${agentId}` : '',
                  phase === 'sent' ? '' : ' · Check delivery before retrying',
                  withdrawal({ id, taskId }),
                ),
              ),
            )
          : 'Nothing active',
      ),
      lane(
        honor ? 'Next candidate' : 'Next',
        next ? el('p', {}, linkFor(next), honor ? ` · ${owner(tasks.get(next))}` : '') : 'No ready approved cards',
        honor ? el('small', { class: 'pm-muted', text: 'The lead checks worker availability. Busy owners keep their cards while other independent work proceeds.' }) : null,
      ),
      lane(
        'Blocked',
        blocked.length
          ? el(
              'ul',
              {},
              ...blocked.map((id) =>
                el(
                  'li',
                  {},
                  linkFor(id),
                  ` · Waiting on ${waitingOn(tasks.get(id))}`,
                ),
              ),
            )
          : 'No blockers',
      ),
      ...(unqueued.length
        ? [
            lane(
              'In progress outside PM',
              el('ul', {}, ...unqueued.map((t) => el('li', {}, linkFor(t.id)))),
            ),
          ]
        : []),
      lane(
        'Needs you',
        attention.length
          ? el(
              'ul',
              {},
              ...attention.map((id) =>
                el(
                  'li',
                  {},
                  linkFor(id),
                  openDecision(id) && p.decisions[id].question
                    ? ` · ${p.decisions[id].question}`
                    : ' · Review on Board',
                ),
              ),
            )
          : 'No pending decisions or reviews',
      ),
    );
    content.replaceChildren(
      head,
      ...(warning ? [warning] : []),
      summary,
      el('div', { class: 'pm-queue-layout' }, queue, side),
    );
  }
  if (project) void load();
  else
    content.replaceChildren(
      el('p', {
        class: 'pm-muted',
        text: 'Select a project to see its PM queue.',
      }),
      boardButton() ?? '',
    );
  return () => {
    remote.close();
    workspace.remove();
  };
}
