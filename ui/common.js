export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((child) => child != null));
  return node;
}
export const label = (name, control) =>
  el('label', { class: 'field' }, name, control);
export const field = (value = '', attrs = {}) =>
  Object.assign(el('input', attrs), { value });
export const area = (value = '', rows = 3) =>
  Object.assign(el('textarea', { rows }), { value });
export const check = (checked = false) =>
  Object.assign(el('input', { type: 'checkbox' }), { checked });
// Compact, native radio groups for fixed-size choices. Give each group its
// own name: the template editor can render multiple question rows in one form.
let radioGroup = 0;
export function radioChoices(title, items, current) {
  const name = `pm-choice-${++radioGroup}`;
  const node = el(
    'fieldset',
    { class: 'pm-radio-group pm-stack' },
    el('legend', { text: title }),
  );
  const inputs = items.map(({ id, label: text }) => {
    const input = field(id, { type: 'radio', name });
    input.checked = id === current;
    node.append(el('label', {}, input, text));
    return input;
  });
  return {
    node,
    get value() {
      return inputs.find((input) => input.checked)?.value ?? '';
    },
  };
}

// Keep catalogs searchable without a dropdown. Inside the Card editor's
// existing modal, expand inline so Core retains ownership of the focus trap.
export function catalogChoice(
  title,
  items,
  current = '',
  { inline = false } = {},
) {
  let value = current ?? '';
  const heading = el('span', { text: title });
  const summary = el('strong');
  const panel = el(inline ? 'section' : 'dialog', {
    class: inline ? 'pm-choice-panel' : 'pm-choice-dialog',
    'aria-label': title,
    ...(inline ? { hidden: '', role: 'region' } : {}),
  });
  const search = field('', { type: 'search', autocomplete: 'off' });
  const matches = el('div', { class: 'pm-choice-results pm-stack' });
  const empty = el('p', {
    class: 'pm-muted',
    role: 'status',
    text: 'No matching options.',
  });
  const trigger = button(
    'Change',
    () => {
      if (inline && !panel.hidden) return close();
      search.value = '';
      draw();
      trigger.focus();
      if (inline) {
        panel.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
      } else if (typeof panel.showModal === 'function') panel.showModal();
      else panel.setAttribute('open', '');
      search.focus();
    },
    inline ? { 'aria-expanded': 'false' } : { 'aria-haspopup': 'dialog' },
  );
  const node = el(
    'div',
    { class: 'field pm-choice' },
    heading,
    el('div', { class: 'pm-choice-row' }, summary, trigger),
    panel,
  );
  function close() {
    if (inline) {
      panel.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
    } else if (typeof panel.close === 'function') panel.close();
    else panel.removeAttribute('open');
    trigger.focus();
  }
  function refresh() {
    const caption =
      items.find(({ id }) => id === value)?.label ??
      (value ? `Unavailable (${value})` : 'Not selected');
    summary.textContent = caption;
    trigger.setAttribute('aria-label', `Change ${title}: ${caption}`);
  }
  function draw() {
    const query = search.value.trim().toLowerCase();
    const filtered = items.filter(({ label }) =>
      label.toLowerCase().includes(query),
    );
    matches.replaceChildren(
      ...filtered.map(({ id, label }) =>
        id === value
          ? el('strong', {
              class: 'pm-choice-current',
              text: `${label} · Current`,
            })
          : button(label, () => {
              value = id;
              refresh();
              close();
              node.dispatchEvent(
                new node.ownerDocument.defaultView.Event('change', {
                  bubbles: true,
                }),
              );
            }),
      ),
    );
    empty.hidden = filtered.length > 0;
    matches.scrollTop = 0;
  }
  if (!inline) {
    panel.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    });
  }
  search.addEventListener('input', draw);
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.preventDefault();
  });
  panel.append(
    el(
      'div',
      { class: 'pm-stack' },
      el(
        'div',
        { class: 'pm-choice-row' },
        el('h3', { text: inline ? `Choose ${title.toLowerCase()}` : title }),
        button(inline ? 'Cancel' : 'Close', close),
      ),
      label('Search options', search),
      matches,
      empty,
    ),
  );
  refresh();
  return {
    node,
    trigger,
    get value() {
      return value;
    },
    replaceItems(next) {
      items = next;
      refresh();
    },
  };
}
export function button(text, handler, attrs = {}) {
  const b = el('button', {
    type: 'button',
    class: 'secondary',
    text,
    ...attrs,
  });
  b.addEventListener('click', handler);
  return b;
}
export const section = (title, ...children) =>
  el('section', { class: 'pm-panel' }, el('h3', { text: title }), ...children);
export function feedback(node, text = '', error = false) {
  node.textContent = text;
  node.setAttribute('role', error ? 'alert' : 'status');
  node.className = error ? 'settings-request-error' : 'settings-help';
}
export function client(api) {
  const controller = new AbortController();
  return {
    close: () => controller.abort(),
    get closed() {
      return controller.signal.aborted;
    },
    async request(path, body) {
      const result = await api(path, {
        signal: controller.signal,
        ...(body
          ? {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }
          : {}),
      });
      if (!result?.ok)
        throw new Error(
          result?.message || result?.error || 'PM request failed.',
        );
      return result;
    },
  };
}
export const styles = () =>
  el('style', {
    text: `
  .pm-ui { display:grid; gap:1rem; min-width:0; overflow-wrap:anywhere; }
  .pm-ui h2,.pm-ui h3,.pm-ui p { margin:0; }
  .pm-ui input:not([type=checkbox]):not([type=radio]),.pm-ui select,.pm-ui textarea { width:100%; min-width:0; }
  .pm-ui textarea { box-sizing:border-box; padding:.55rem .65rem; resize:vertical; font:inherit; font-weight:400; color:var(--text); background:var(--surface-input); border:1px solid var(--line); border-radius:.45rem; }
  .pm-ui a,.pm-ui a:visited { color:var(--text-strong,var(--text)); text-underline-offset:.2em; }
  .pm-ui a:hover { color:var(--accent); }
  .pm-ui :focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  .pm-ui .pm-picker-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:.65rem; align-items:end; max-width:42rem; }
  .pm-ui .pm-picker-row .field { margin:0; }
  @media (max-width:420px) { .pm-ui .pm-picker-row { grid-template-columns:minmax(0,1fr); } }
  .pm-ui .field { display:grid; gap:.35rem; min-width:0; }
  .pm-ui .pm-actions,.pm-ui .pm-checks { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem; }
  .pm-ui .pm-checks label { display:inline-flex; align-items:center; gap:.35rem; }
  .pm-ui .pm-radio-group { border:0; padding:0; }
  .pm-ui .pm-radio-group legend { padding:0; margin-block-end:.35rem; }
  .pm-ui .pm-radio-group label { display:flex; align-items:center; gap:.5rem; margin:0; }
  .pm-ui .pm-radio-group input { flex:none; margin:0; accent-color:var(--accent); }
  .pm-ui .pm-choice-row { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:.5rem; }
  .pm-ui .pm-choice-dialog { inline-size:min(36rem,calc(100% - 2rem)); max-block-size:80vh; box-sizing:border-box; color:var(--text); background:var(--panel); border:1px solid var(--line); border-radius:.6rem; }
  .pm-ui .pm-choice-panel { padding:.75rem; border:1px solid var(--line); border-radius:.6rem; background:var(--panel); }
  .pm-ui .pm-choice-dialog::backdrop { background:#0008; }
  .pm-ui .pm-choice-results { max-block-size:50vh; overflow:auto; padding:.2rem; }
  .pm-ui .pm-choice-results button { text-align:start; white-space:normal; }
  .pm-ui .pm-choice-current { padding:.35rem; }
  .pm-ui .pm-panel { display:grid; gap:.75rem; min-width:0; }
  .pm-ui .pm-stack { display:grid; gap:.65rem; min-width:0; }
  .pm-ui .pm-form-fields { border:0; padding:0; }
  .pm-ui fieldset { min-width:0; margin:0; border:1px solid var(--line); border-radius:.5rem; padding:.75rem; }
  .pm-ui .pm-grid { display:grid; gap:.75rem; grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr)); }
  .pm-ui .pm-checks[hidden],.pm-ui [hidden],.pm-ui .settings-help:empty { display:none; }
  .pm-ui.pm-workspace { max-width:88rem; margin-inline:auto; }
  .pm-workspace > [role=status]:empty { display:none; }
  .pm-workspace .pm-panel { border:1px solid var(--line); background:var(--panel); border-radius:.6rem; padding:1rem; align-content:start; }
  .pm-board-actions { grid-template-columns:auto minmax(0,1fr); align-items:center; }
  .pm-board-actions:has(button[hidden]):has(.settings-help:empty) { display:none; }
  .pm-workspace .pm-plan-summary { margin:0; display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr)); }
  .pm-workspace dt { color:var(--muted); font-size:.8rem; }
  .pm-workspace dd { margin:.25rem 0 0; font-weight:600; }
  .pm-workspace .pm-task-row { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:.65rem; }
  .pm-workspace .pm-queue-layout { display:grid; grid-template-columns:minmax(0,2fr) minmax(14rem,1fr); gap:1rem; align-items:start; }
  @media(max-width:850px) { .pm-workspace .pm-queue-layout { grid-template-columns:minmax(0,1fr); } }
  .pm-workspace .pm-dispatch-list { max-height:55vh; overflow:auto; counter-reset:pm-row; }
  .pm-workspace .pm-dispatch-list > li::before { content:counter(pm-row); color:var(--muted); font-size:.8rem; min-width:1.25rem; }
  .pm-workspace .pm-dispatch-list > li { counter-increment:pm-row; padding:.65rem 0; border-top:1px solid var(--line); }
  .pm-workspace .pm-dispatch-list > .pm-active-row { border-inline-start:2px solid var(--accent); padding-inline-start:.6rem; }
  .pm-workspace .pm-signal { display:grid; gap:.35rem; border-top:1px solid var(--line); padding-top:.55rem; }
  .pm-workspace .pm-signal ul { padding-inline-start:1.25rem; margin:0; }
  .pm-task-editor .pm-review-proof { padding:.85rem; border:1px solid var(--line); border-radius:.5rem; }
  .pm-task-editor .pm-review-proof p { white-space:pre-wrap; }
  .pm-task-editor .pm-review-proof ul { margin:0; padding-inline-start:1.2rem; }
  .pm-workspace ol { margin:0; padding-inline-start:1.5rem; }
  .pm-workspace li + li { margin-block-start:.5rem; }
  .pm-workspace .pm-queue-row { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:.5rem; }
  .pm-workspace .pm-queue-row > div:first-child { flex:1 1 10rem; min-width:0; }
  .pm-ui .pm-muted { color:var(--muted); }
`,
  });
