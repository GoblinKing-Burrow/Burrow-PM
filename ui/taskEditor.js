import {
  area,
  client,
  catalogChoice,
  el,
  label,
  styles,
} from './common.js';

function evidenceHref(value) {
  if (typeof value !== 'string' || !/^(https?:\/\/|\/api\/)/i.test(value))
    return null;
  try {
    const url = new URL(value, document.location.origin);
    if (value.startsWith('/'))
      return url.origin === document.location.origin ? url.href : null;
    return ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function reviewProof(handoff) {
  if (!handoff || typeof handoff !== 'object') return null;
  const items = [
    ['What was done', handoff.done],
    ['Verification', handoff.verification],
    ['Still open', handoff.open],
  ].filter(([, value]) => typeof value === 'string' && value.trim());
  const links = (
    Array.isArray(handoff.evidence) ? handoff.evidence : []
  ).flatMap((value) => {
    const href = evidenceHref(value);
    return href
      ? [
          el(
            'li',
            {},
            el('a', {
              text: value,
              href,
              target: '_blank',
              rel: 'noopener noreferrer',
            }),
          ),
        ]
      : [];
  });
  if (!items.length && !links.length) return null;
  return el(
    'section',
    { class: 'pm-stack pm-review-proof', 'aria-label': 'Review proof' },
    el('h3', { text: 'Review proof' }),
    ...items.map(([title, value]) =>
      el(
        'div',
        { class: 'pm-stack' },
        el('strong', { text: title }),
        el('p', { text: value }),
      ),
    ),
    links.length ? el('ul', {}, ...links) : null,
  );
}

// All edits are collected by Core at submit. This mount never writes a task.
export function mountTaskEditor({ root, api, projectId, task }) {
  const remote = client(api);
  const surface = el('div', { class: 'pm-ui pm-task-editor' }, styles());
  const metadata = task?.metadata?.burrowPm ?? {};
  const proof = reviewProof(metadata.handoff);
  if (proof) surface.append(proof);
  root.replaceChildren(surface);
  let collect = () => {
    throw new Error('PM task fields are still loading.');
  };

  const ready = remote.request('/state').then(({ state }) => {
    if (remote.closed) return;
    const all = state.projects['@all'];
    const project = Object.hasOwn(state.projects, projectId)
      ? state.projects[projectId]
      : all?.rules.projectIds?.includes(projectId)
        ? all
        : null;
    if (!project) {
      collect = () => null;
      if (!proof) surface.remove();
      return;
    }
    const answers = task
      ? (metadata.answers ?? project.answers?.[task.id] ?? {})
      : {};
    const templates = new Map(
      Object.values(state.templates ?? {}).map((template) => [
        template.id,
        template,
      ]),
    );
    const terminal = task && ['done', 'cancelled'].includes(task.status);
    const saved =
      task && metadata.template && typeof metadata.template === 'object'
        ? metadata.template
        : null;
    const legacy =
      task && !Object.hasOwn(metadata, 'template')
        ? (project.rules.questions ?? [])
        : [];
    const choices = [
      { id: 'none', label: 'No template' },
      ...(saved || legacy.length
        ? [
            {
              id: 'prior',
              label: saved
                ? `${saved.name} (saved on this task)`
                : 'Saved task questions (legacy)',
            },
          ]
        : []),
      ...[...templates.values()].map((template) => ({
        id: `library:${template.id}`,
        label: template.name,
      })),
    ];
    const defaultId = project.rules.defaultTemplateId;
    const initial = task
      ? saved || legacy.length
        ? 'prior'
        : 'none'
      : templates.has(defaultId)
        ? `library:${defaultId}`
        : 'none';
    const picker = catalogChoice('Template', choices, initial, {
      inline: true,
    });
    picker.trigger.disabled = Boolean(terminal);
    const questionFields = el('div', { class: 'pm-stack' });
    const questionValues = new Map();
    let questions = [];
    const selectedTemplate = () =>
      picker.value === 'prior'
        ? saved
        : (templates.get(picker.value.slice('library:'.length)) ?? null);
    function drawQuestions() {
      const key = picker.value;
      const items =
        key === 'prior'
          ? (saved?.questions ?? legacy)
          : (selectedTemplate()?.questions ?? []);
      const valuesByQuestion = questionValues.get(key) ?? new Map();
      questionValues.set(key, valuesByQuestion);
      questions = items.map((question) => {
        const original =
          key === initial && Object.hasOwn(answers, question.id)
            ? answers[question.id]
            : '';
        const control = area(valuesByQuestion.get(question.id) ?? original, 2);
        control.addEventListener('input', () =>
          valuesByQuestion.set(question.id, control.value),
        );
        control.readOnly = Boolean(terminal);
        control.required = !terminal && question.requirement === 'save';
        const hint =
          question.requirement === 'save'
            ? ' (required to save)'
            : question.requirement === 'queue'
              ? ' (required to queue)'
              : '';
        return {
          question,
          control,
          value: original,
          field: label(question.label + hint, control),
        };
      });
      questionFields.replaceChildren(...questions.map((item) => item.field));
    }
    picker.node.addEventListener('change', drawQuestions);
    drawQuestions();
    if (templates.size || saved || legacy.length)
      surface.append(
        el(
          'fieldset',
          { class: 'pm-stack' },
          el('legend', { text: 'Task questions' }),
          picker.node,
          questionFields,
        ),
      );
    else if (!proof) surface.remove();
    collect = () => {
      if (terminal) return null;
      const missing = questions.filter(
        ({ question, control }) =>
          question.requirement === 'save' && !control.value.trim(),
      );
      if (missing.length) {
        missing[0].control.focus();
        throw new Error(
          `Missing required answers: ${missing.map(({ question }) => question.label).join(', ')}.`,
        );
      }
      const patch = {};
      const templateChanged = picker.value !== initial;
      if (!task || templateChanged) {
        const template = selectedTemplate();
        patch.template = template
          ? {
              id: template.id,
              name: template.name,
              questions: structuredClone(template.questions),
            }
          : null;
      }
      if (
        templateChanged ||
        questions.some(({ control, value }) => control.value !== value)
      ) {
        patch.answers = {
          ...(!templateChanged && answers),
          ...Object.fromEntries(
            questions.flatMap(({ question, control, value }) =>
              templateChanged || control.value !== value
                ? [[question.id, control.value]]
                : [],
            ),
          ),
        };
      }
      return Object.keys(patch).length ? { burrowPm: patch } : null;
    };
  });
  // Standalone callers may not observe readiness; Core receives the original rejection.
  void ready.catch(() => {});
  return {
    ready,
    collect: () => collect(),
    unmount() {
      remote.close();
      surface.remove();
    },
  };
}
