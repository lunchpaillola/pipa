// Same-origin JSON contract (all writes return 2xx on success, otherwise { error }).
// GET /api/tasks -> { tasks: Task[], interactions: { taskId, type, sessionId, request, busy? }[] }
// Task is the task-store record (optional sessionUrl is a verified HTTP(S) link).
// Interactions are live native metadata only: type permission/question/form, request.id
// and native request shape. Server must omit settled/unverified interactions.
// POST /api/tasks -> { title } (Inbox)
// PATCH /api/tasks/:id -> task-store edit fields (including one-based Ready position)
// POST /api/tasks/:id/comments -> { text }
// POST /api/tasks/:id/interactions -> { type, sessionId, requestId, decision }
// decision is the native callback shape: {type:'reply',reply:'once'|'always'},
// {type:'reject'}, {type:'answer',answers:string[][]} (question), or
// {type:'answer',answer:object} (form). Server revalidates live request and authorization.
export function taskPage(session) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pipa tasks</title>
<style>
:root{color-scheme:light dark;--paper:#faf9f5;--ink:#272722;--muted:#625f55;--line:#d9d6ca;--accent:#805a00;--field:#fff;--danger:#a32424;font:17px/1.45 system-ui,-apple-system,sans-serif}
@media(prefers-color-scheme:dark){:root{--paper:#201f1c;--ink:#f3f0e7;--muted:#bcb6a8;--line:#49453b;--accent:#f2c75b;--field:#2b2924;--danger:#ffaaaa}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);accent-color:var(--accent)}main{max-width:38rem;margin:auto;padding:1.5rem 1.15rem 3rem}header{display:flex;align-items:center;justify-content:space-between;gap:1rem}h1{font-size:2rem;letter-spacing:-.035em;margin:0}h2{font-size:1.05rem;margin:1.65rem 0 .4rem}h3{font-size:1rem;margin:.8rem 0 .25rem}p{margin:.4rem 0;white-space:pre-wrap;overflow-wrap:anywhere}button,input,textarea,select{font:inherit;color:inherit}button,input,select,textarea{min-height:44px}button{border:0;background:transparent;color:var(--accent);font-weight:600;cursor:pointer;padding:.5rem .65rem;border-radius:.3rem}button:hover{background:var(--line)}button:disabled{opacity:.55;cursor:default}button.danger{color:var(--danger)}input:not([type=radio]):not([type=checkbox]),textarea,select{width:100%;min-width:0;background:var(--field);border:1px solid var(--line);border-radius:.35rem;padding:.5rem .65rem}textarea{resize:vertical}label{display:block;margin:.6rem 0 .2rem}label.choice{display:flex;align-items:center;gap:.65rem;min-height:44px;margin:0;overflow-wrap:anywhere}input[type=radio],input[type=checkbox]{min-height:0;width:1.1rem;height:1.1rem;flex:none}a{color:var(--accent);text-underline-offset:.16em;overflow-wrap:anywhere}:focus-visible{outline:2px solid var(--accent);outline-offset:3px}::selection{background:var(--accent);color:var(--paper)}.muted,small{color:var(--muted);font-size:.85rem}.row{border-bottom:1px solid var(--line)}summary{cursor:pointer;min-height:48px;padding:.65rem .15rem;overflow-wrap:anywhere}summary small{display:block;margin-left:1rem}details[open]>summary{font-weight:600}.body{padding:0 .2rem 1rem 1.15rem}.actions{display:flex;flex-wrap:wrap;gap:.35rem;align-items:center;margin:.35rem 0}.add{display:flex;gap:.4rem;margin:1rem 0}.add input{flex:1}.add button{flex:none}fieldset{min-width:0;margin:.6rem 0;padding:.5rem .7rem;border:1px solid var(--line);border-radius:.35rem}legend{overflow-wrap:anywhere;max-width:100%;font-weight:600}.request{border-top:1px solid var(--line);padding:.6rem 0}.comment{margin:.7rem 0}.error{color:var(--danger)}#notice{min-height:1.3em;font-size:.85rem}#notice:empty{display:none}.done summary{color:var(--muted)}
</style></head><body><main><header><h1>Tasks</h1><button id="refresh" type="button">Refresh</button></header>
<form id="add" class="add"><input name="title" aria-label="New task title" placeholder="Add a task…" required><button>Add</button></form>
<p id="notice" role="status" aria-live="polite"></p><div id="list" aria-busy="true"><p class="muted">Loading tasks…</p></div><noscript>Enable JavaScript to view your tasks.</noscript></main>
<script>(${taskClient.toString()})(${session ? JSON.stringify(session) : ''});</script></body></html>`;
}

function taskClient(session) {
  if (session) {
    history.replaceState(null, '', '/');
    sessionStorage.setItem('pipa-task-session', session);
  }
  const credential = globalThis.sessionStorage?.getItem('pipa-task-session');
  const list = document.getElementById('list');
  const notice = document.getElementById('notice');
  const sections = [['Review', 'Review / needs you'], ['Running', 'Running'], ['Ready', 'Ready'], ['Inbox', 'Inbox'], ['Done', 'Done']];
  let busy = false;
  let polling;
  let pollFailed = false;
  let snapshot;
  let rows = new Map();
  let draftFields = new Map();
  const el = (tag, text, parent) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (parent) parent.append(node);
    return node;
  };
  function link(parent, value, label) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol)) return;
      const anchor = el('a', label ?? value, parent);
      anchor.href = url.href;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
    } catch { /* Invalid links are not navigable. */ }
  }
  async function request(path, method = 'GET', data) {
    const response = await fetch(path, { method, mode: 'same-origin', credentials: 'omit', redirect: 'error', cache: 'no-store', headers: { Authorization: `Bearer ${credential ?? ''}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Request failed. Refresh and try again.');
    return method === 'GET' ? response.json() : undefined;
  }
  async function run(action, control) {
    if (busy) return;
    busy = true;
    control.disabled = true;
    notice.className = '';
    notice.textContent = 'Working…';
    try {
      await polling;
      await action();
      await refresh();
      pollFailed = false;
      notice.textContent = 'Up to date.';
    } catch (error) {
      notice.className = 'error';
      notice.textContent = error.message;
    } finally { busy = false; control.disabled = false; }
  }
  function button(parent, title, action, danger = false) {
    const node = el('button', title, parent);
    node.type = 'button';
    if (danger) node.className = 'danger';
    node.onclick = () => run(action, node);
    return node;
  }
  function field(parent, title, tag = 'input', value = '') {
    const label = el('label', title, parent);
    const node = el(tag, undefined, label);
    node.value = value ?? '';
    return node;
  }
  function actions(parent) { const row = el('div', undefined, parent); row.className = 'actions'; return row; }
  function submit(form, title, action) {
    const control = el('button', title, form);
    form.onsubmit = event => {
      event.preventDefault();
      const submitted = new Map([...draftFields.values()].filter(entry => entry.form === form).map(entry => [entry.node, { entry, value: fieldValue(entry.node) }]));
      run(() => action(submitted), control);
    };
  }
  function fieldValue(node) { return ['checkbox', 'radio'].includes(node.type) ? !!node.checked : node.value; }
  function registerDraft(form, scope) {
    for (const [index, node] of [...form.querySelectorAll('input, textarea, select')].entries()) {
      draftFields.set(JSON.stringify([scope, index]), { node, form, initial: fieldValue(node) });
    }
  }
  function choices(parent, options, multiple, custom, name, required = true, defaults = []) {
    const inputs = options.map(option => {
      const label = el('label', undefined, parent); label.className = 'choice';
      const input = el('input', undefined, label);
      input.type = multiple ? 'checkbox' : 'radio'; input.name = name;
      const value = typeof option === 'string' ? option : option.value ?? option.label;
      input.checked = defaults.includes(value);
      el('span', typeof option === 'string' ? option : option.label, label);
      if (typeof option === 'object' && option.description) el('small', option.description, label);
      return { input, value };
    });
    const extra = custom ? field(parent, options.length ? 'Custom answer' : 'Answer') : null;
    return () => {
      const selected = inputs.filter(item => item.input.checked).map(item => item.value);
      if (extra?.value.trim()) {
        if (!multiple && selected.length) throw new Error('Choose an option or enter a custom answer.');
        selected.push(extra.value);
      }
      if (required && !selected.length) throw new Error('Select or enter an answer.');
      return selected;
    };
  }
  function validForm(fields) {
    if (!Array.isArray(fields) || !fields.length) return false;
    const earlier = new Set();
    for (const spec of fields) {
      if (!spec || typeof spec.key !== 'string' || !spec.key || earlier.has(spec.key)
        || !['string', 'number', 'integer', 'boolean', 'multiselect', 'external'].includes(spec.type)
        || spec.when !== undefined && (!Array.isArray(spec.when) || spec.when.some(condition => !condition || !earlier.has(condition.key) || !['eq', 'neq'].includes(condition.op) || !['string', 'number', 'boolean'].includes(typeof condition.value)))
        || spec.options !== undefined && (!Array.isArray(spec.options) || spec.options.some(option => !option || typeof option.label !== 'string' || typeof option.value !== 'string'))
        || spec.type === 'multiselect' && !Array.isArray(spec.options)
        || spec.type === 'external' && (!URL.canParse(spec.url) || !['http:', 'https:'].includes(new URL(spec.url).protocol))) return false;
      earlier.add(spec.key);
    }
    return true;
  }
  function nativeInteraction(parent, task, interaction) {
    const { type, sessionId, request: native } = interaction;
    const send = decision => request('/api/tasks/' + task.id + '/interactions', 'POST', { type, sessionId, requestId: native.id, decision });
    const box = el('fieldset', undefined, parent); box.className = 'request';
    box.style.borderWidth = '1px 0 0';
    box.disabled = !!interaction.busy;
    if (box.disabled) el('p', 'Response in progress…', box);
    try {
      if (!native || typeof native.id !== 'string' || !native.id) throw new Error('Invalid request.');
      if (type === 'permission') {
        el('h3', 'Permission requested', box);
        el('p', native.permission ?? native.action ?? 'Action not specified', box);
        if (native.tool?.name) el('p', 'Tool: ' + native.tool.name, box);
        if (native.tool?.input) el('p', JSON.stringify(native.tool.input, null, 2), box);
        for (const resource of native.patterns ?? native.resources ?? []) el('p', resource, box);
        const row = actions(box);
        button(row, 'Allow once', () => send({ type: 'reply', reply: 'once' }));
        button(row, 'Always allow', () => send({ type: 'reply', reply: 'always' }));
        button(row, 'Reject', () => send({ type: 'reject' }), true);
        return;
      }
      if (type !== 'question' && type !== 'form') return;
      el('h3', native.title || (type === 'question' ? 'Question' : 'OpenCode form'), box);
      const form = el('form', undefined, box);
      if (type === 'question' && Array.isArray(native.questions) && native.questions.length) {
        const getters = native.questions.map((question, index) => {
          const group = el('fieldset', undefined, form);
          el('legend', question.header || 'Question ' + (index + 1), group);
          el('p', question.question, group);
          return choices(group, question.options ?? [], !!question.multiple, question.custom !== false, 'q' + index);
        });
        submit(form, 'Submit answers', () => send({ type: 'answer', answers: getters.map(get => get()) }));
      } else if (type === 'form' && validForm(native.fields)) {
        const entries = [];
        const effective = () => {
          const answers = Object.create(null);
          for (const entry of entries) {
            const { spec, group, read } = entry;
            group.hidden = !(spec.when ?? []).every(condition => {
              if (!Object.hasOwn(answers, condition.key)) return false;
              const value = answers[condition.key];
              const equal = Array.isArray(value) ? value.includes(condition.value) : value === condition.value;
              return condition.op === 'eq' ? equal : !equal;
            });
            group.disabled = group.hidden || group.style.display === 'none';
            if (group.hidden) continue;
            const value = read();
            if (value !== undefined) answers[spec.key] = value;
            else if (Object.hasOwn(spec, 'default')) answers[spec.key] = spec.default;
          }
          return answers;
        };
        for (const [index, spec] of native.fields.entries()) {
          const group = el('fieldset', undefined, form);
          el('legend', spec.title || spec.key, group);
          if (spec.description) el('p', spec.description, group);
          let read;
          if (spec.hidden && (Object.hasOwn(spec, 'default') || !spec.required)) { group.style.display = 'none'; read = () => undefined; }
          else if (spec.type === 'external') {
            link(group, spec.url, 'Open link');
            const label = el('label', undefined, group); label.className = 'choice';
            const input = el('input', undefined, label); input.type = 'checkbox'; el('span', 'I finished', label);
            read = () => input.checked ? true : undefined;
          } else if (['number', 'integer'].includes(spec.type)) {
            const input = field(group, 'Answer'); input.type = 'number'; input.step = spec.type === 'integer' ? '1' : 'any';
            read = () => input.value === '' ? undefined : input.valueAsNumber;
          } else if (spec.type === 'string' && !spec.options?.length) {
            const input = field(group, 'Answer', 'textarea');
            read = () => input.value.trim() ? input.value : undefined;
          } else if (['string', 'boolean', 'multiselect'].includes(spec.type)) {
            const multiple = spec.type === 'multiselect';
            const options = spec.type === 'boolean' ? [{ label: 'Yes', value: true }, { label: 'No', value: false }] : spec.options ?? [];
            const get = choices(group, options, multiple, spec.type !== 'boolean' && (spec.custom || !options.length), 'f' + index, false, multiple && Array.isArray(spec.default) ? spec.default : []);
            read = () => {
              const values = get();
              if (!multiple) return values[0];
              if (values.length || Object.hasOwn(spec, 'default') || [...group.querySelectorAll('input')].some(input => input.dataset.touched)) return values;
            };
          } else { el('p', 'This field is not supported. Dismiss the request or answer in OpenCode.', group); read = () => undefined; }
          entries.push({ spec, group, read });
        }
        form.oninput = event => {
          if (event?.target) event.target.dataset.touched = 'true';
          try { effective(); } catch {}
        };
        effective();
        submit(form, 'Submit form', () => {
          const answer = effective();
          for (const { spec, group } of entries) {
            if (group.hidden) continue;
            if (!['string', 'number', 'integer', 'boolean', 'multiselect', 'external'].includes(spec.type)) throw new Error('Unsupported form field.');
            if ((spec.required || spec.type === 'external') && (!Object.hasOwn(answer, spec.key) || spec.type === 'multiselect' && !Object.hasOwn(spec, 'default') && !answer[spec.key].length)) throw new Error('Answer ' + (spec.title || spec.key) + '.');
            if (['number', 'integer'].includes(spec.type) && Object.hasOwn(answer, spec.key) && (!Number.isFinite(answer[spec.key]) || spec.type === 'integer' && !Number.isInteger(answer[spec.key]))) throw new Error('Enter a valid number.');
          }
          return send({ type: 'answer', answer });
        });
      } else throw new Error('Unsupported request.');
      registerDraft(form, [task.id, type, sessionId, native]);
      button(actions(box), 'Dismiss', () => send({ type: 'reject' }), true);
    } catch {
      box.replaceChildren();
      el('h3', 'OpenCode request', box);
      el('p', 'This request cannot be answered here. Answer in OpenCode or dismiss it.', box);
      if (native && typeof native.id === 'string' && native.id && ['permission', 'question', 'form'].includes(type)) button(actions(box), 'Dismiss', () => send({ type: 'reject' }), true);
    }
  }
  function renderTask(parent, task, interactions, readyIndex, readyCount, open) {
    const path = '/api/tasks/' + task.id;
    const edit = data => request(path, 'PATCH', data);
    const row = el('details', undefined, parent); row.className = 'row' + (task.status === 'Done' ? ' done' : ''); row.dataset.id = task.id; row.open = open;
    const summary = el('summary', task.title, row);
    if (task.category || interactions.length || task.status === 'Running') el('small', [task.category, interactions.length ? 'Needs a response' : '', task.status === 'Running' ? 'Running' : ''].filter(Boolean).join(' · '), summary);
    const body = el('div', undefined, row); body.className = 'body';
    if (task.description) el('p', task.description, body);
    if (task.sessionId) { const line = el('p', 'Session: ', body); if (task.sessionUrl) link(line, task.sessionUrl, task.sessionId); else line.append(document.createTextNode(task.sessionId)); }
    if (task.owner) el('p', 'Owner: ' + task.owner, body);
    if (task.source) { const line = el('p', 'Source: ' + task.source, body); link(line, task.source, ' Open'); }
    for (const result of task.resultLinks ?? []) link(el('p', undefined, body), result);
    for (const interaction of interactions) nativeInteraction(body, task, interaction);
    const moves = actions(body);
    if (task.status === 'Ready') {
      if (readyIndex > 0) button(moves, 'Move up', () => edit({ position: readyIndex }));
      if (readyIndex + 1 < readyCount) button(moves, 'Move down', () => edit({ position: readyIndex + 2 }));
    }
    if (task.status === 'Review') button(moves, 'Mark done', () => edit({ status: 'Done' }));
    const editBox = el('details', undefined, body); el('summary', 'Edit task', editBox);
    const form = el('form', undefined, editBox);
    const title = field(form, 'Title', 'input', task.title); title.required = true;
    const description = field(form, 'Description', 'textarea', task.description);
    const category = field(form, 'Category', 'input', task.category);
    const status = field(form, 'Status', 'select');
    for (const [name] of sections) if (name !== 'Running' || task.status === 'Running') { const option = el('option', name, status); option.value = name; }
    status.value = task.status;
    submit(form, 'Save changes', async submitted => {
      const data = {};
      for (const [name, node] of Object.entries({ title, description, category, status })) {
        const { entry, value } = submitted.get(node);
        if (value !== entry.initial) data[name] = name === 'title' ? value.trim() : name === 'category' ? value.trim() || null : value;
      }
      if (!Object.keys(data).length) return;
      await edit(data);
      for (const { entry, value } of submitted.values()) entry.initial = value;
    });
    registerDraft(form, [task.id, 'edit']);
    el('h3', 'Comments', body);
    for (const comment of task.comments ?? []) {
      const line = el('div', undefined, body); line.className = 'comment';
      if (comment.author || comment.at) { const meta = el('small', [comment.author, comment.at].filter(Boolean).join(' · '), line); meta.className = 'muted'; }
      el('p', comment.text, line);
    }
    const commentForm = el('form', undefined, body);
    const comment = field(commentForm, 'Add a comment', 'textarea'); comment.required = true;
    submit(commentForm, 'Post comment', async submitted => {
      const { value } = submitted.get(comment);
      await request(path + '/comments', 'POST', { text: value.trim() });
      if (comment.value === value) comment.value = '';
    });
    registerDraft(commentForm, [task.id, 'comment']);
    rows.set(task.id, { row, editBox, pending: interactions.length > 0 });
  }
  async function refresh(poll = false) {
    list.setAttribute('aria-busy', 'true');
    try {
      const { tasks, interactions = [] } = await request('/api/tasks');
      // A write may have captured fields from the current DOM while this poll was in flight.
      if (poll && busy) return;
      const nextSnapshot = JSON.stringify([tasks, interactions]);
      if (nextSnapshot === snapshot) return;
      const previousRows = rows;
      const previousFields = draftFields;
      const focused = document.activeElement;
      rows = new Map();
      draftFields = new Map();
      const ready = tasks.filter(task => task.status === 'Ready');
      const needs = task => interactions.filter(item => item.taskId === task.id);
      list.replaceChildren();
      for (const [status, label] of sections) {
        const group = el('section', undefined, list);
        const heading = el('h2', label, group); heading.id = 'section-' + status; group.setAttribute('aria-labelledby', heading.id);
        const items = tasks.filter(task => (needs(task).length ? 'Review' : task.status) === status);
        if (!items.length) { const empty = el('p', 'No tasks', group); empty.className = 'muted'; }
        for (const task of items) {
          const previous = previousRows.get(task.id);
          const pending = needs(task);
          renderTask(group, task, pending, ready.indexOf(task), ready.length, previous?.row.open || pending.length > 0 && !previous?.pending);
          if (previous) rows.get(task.id).editBox.open = previous.editBox.open;
        }
      }
      const changedForms = new Set();
      let restoreFocus;
      for (const [key, entry] of draftFields) {
        const previous = previousFields.get(key);
        if (!previous) continue;
        const value = fieldValue(previous.node);
        if (previous.node.dataset.touched) {
          entry.node.dataset.touched = 'true';
          changedForms.add(entry.form);
        }
        if (value !== previous.initial) {
          if (['checkbox', 'radio'].includes(entry.node.type)) entry.node.checked = value;
          else entry.node.value = value;
          changedForms.add(entry.form);
        }
        if (previous.node === focused) restoreFocus = entry.node;
      }
      for (const form of changedForms) form.oninput?.();
      if (restoreFocus) {
        restoreFocus.focus({ preventScroll: true });
        if (typeof focused.selectionStart === 'number') restoreFocus.setSelectionRange?.(focused.selectionStart, focused.selectionEnd, focused.selectionDirection);
      }
      snapshot = nextSnapshot;
    } finally { list.setAttribute('aria-busy', 'false'); }
  }
  const add = document.getElementById('add');
  add.onsubmit = event => {
    event.preventDefault();
    const value = add.elements.title.value;
    run(async () => {
      await request('/api/tasks', 'POST', { title: value.trim() });
      if (add.elements.title.value === value) add.reset();
    }, add.querySelector('button'));
  };
  const refreshButton = document.getElementById('refresh');
  refreshButton.onclick = () => run(async () => {}, refreshButton);
  refreshButton.click();
  setInterval(() => {
    if (busy || polling) return;
    polling = refresh(true).then(() => {
      if (pollFailed && !busy) { notice.className = ''; notice.textContent = 'Up to date.'; }
      pollFailed = false;
    }).catch(error => {
      if (!busy) { pollFailed = true; notice.className = 'error'; notice.textContent = error.message; }
    }).finally(() => { polling = undefined; });
    return polling;
  }, 5000);
}
