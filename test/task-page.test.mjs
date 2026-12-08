import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { taskPage } from '../src/task-page.mjs';

// Tiny DOM boundary fixture: execute the actual inline page script, not a copy of its logic.
function fixture(tasks, interactions = [], mutate) {
  class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.style = {}; this.value = ''; }
    append(node) { this.children.push(node); }
    setAttribute() {}
    replaceChildren() { this.children = []; }
    querySelectorAll(selector) { return this.children.flatMap(child => [child, ...(child.querySelectorAll?.(selector) ?? [])]).filter(child => selector.split(', ').includes(child.tag)); }
    focus() { document.activeElement = this; }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    click() { return this.onclick?.(); }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
    reset() { this.elements.title.value = ''; }
  }
  const list = new Node('div'), notice = new Node('p'), add = new Node('form'), refresh = new Node('button');
  add.elements = { title: new Node('input') };
  add.append(new Node('button'));
  const calls = [];
  let heldRead;
  const document = { getElementById: id => ({ list, notice, add, refresh })[id], createElement: tag => new Node(tag), createTextNode: text => ({ textContent: text }) };
  const fetch = async (path, options) => {
    calls.push({ path, ...options });
    if (options.method !== 'GET' && mutate) return mutate(path, options);
    if (options.method === 'GET' && heldRead) {
      const receipt = heldRead;
      heldRead = undefined;
      await receipt.promise;
    }
    return { ok: true, json: async () => ({ tasks, interactions }) };
  };
  const script = taskPage().match(/<script>([\s\S]*?)<\/script>/)[1];
  let tick;
  vm.runInNewContext(script, { document, fetch, URL, sessionStorage: { getItem: () => 'fixture-session' }, setInterval: callback => { tick = callback; } });
  const flatten = node => [node, ...(node.children ?? []).flatMap(flatten)];
  return { list, add, calls, document, holdRead: () => (heldRead = Promise.withResolvers()), tick: () => tick(), flatten: () => flatten(list), settle: () => new Promise(resolve => setImmediate(resolve)) };
}
const task = (id, status, title, extra = {}) => ({ id, status, title, description: '', comments: [], resultLinks: [], ...extra });

test('single static page orders sections and Ready rows, retains text and refuses unsafe links', async () => {
  const f = fixture([task(3, 'Ready', '<img onerror=alert(1)>', { resultLinks: ['javascript:alert(1)', 'https://example.com/result'] }), task(1, 'Inbox', 'Inbox task'), task(2, 'Ready', 'Second'), task(4, 'Review', 'Review task')]);
  await f.settle();
  const nodes = f.flatten();
  assert.deepEqual(nodes.filter(n => n.tag === 'h2').map(n => n.textContent), ['Review / needs you', 'Running', 'Ready', 'Inbox', 'Done']);
  assert.deepEqual(nodes.filter(n => n.tag === 'details' && n.dataset.id).map(n => n.children[0].textContent), ['Review task', '<img onerror=alert(1)>', 'Second', 'Inbox task']);
  assert.deepEqual(nodes.filter(n => n.tag === 'a').map(n => n.href), ['https://example.com/result']);
  assert.equal(taskPage().includes('innerHTML'), false);
  assert.equal(f.calls[0].credentials, 'omit');
  assert.equal(f.calls[0].mode, 'same-origin');
  assert.equal(f.calls[0].headers.Authorization, 'Bearer fixture-session');
});

test('only supplied pending interaction appears in review and sends the exact native decision', async () => {
  const f = fixture([task(1, 'Running', 'Live'), task(2, 'Running', 'Other')], [{ taskId: 1, type: 'permission', sessionId: 'session', request: { id: 'request', permission: 'read', patterns: ['file'] } }]);
  await f.settle();
  assert.equal(f.list.children[0].children[1].children[0].textContent, 'Live');
  assert.equal(f.flatten().filter(n => n.textContent === 'Allow once').length, 1);
  await f.flatten().find(n => n.textContent === 'Allow once').click();
  await f.settle();
  const call = f.calls.find(c => c.method === 'POST');
  assert.equal(call.path, '/api/tasks/1/interactions');
  assert.deepEqual(JSON.parse(call.body), { type: 'permission', sessionId: 'session', requestId: 'request', decision: { type: 'reply', reply: 'once' } });
});

test('native question answers use selected option labels as arrays', async () => {
  const f = fixture([task(1, 'Running', 'Question task')], [{ taskId: 1, type: 'question', sessionId: 'session', request: { id: 'request', questions: [{ header: 'Pick', question: 'Which?', options: [{ label: 'A' }, { label: 'B' }], multiple: true, custom: false }] } }]);
  await f.settle();
  const nodes = f.flatten();
  nodes.find(n => n.type === 'checkbox').checked = true;
  nodes.find(n => n.tag === 'form' && n.children.some(c => c.textContent === 'Submit answers')).onsubmit({ preventDefault() {} });
  await f.settle();
  assert.deepEqual(JSON.parse(f.calls.find(c => c.method === 'POST').body).decision, { type: 'answer', answers: [['A']] });
});

test('automatic refresh removes externally settled controls and preserves task drafts, focus and expansions', async () => {
  const tasks = [task(1, 'Running', 'Live'), task(2, 'Inbox', 'Other')];
  const interactions = [{ taskId: 1, type: 'permission', sessionId: 'session', request: { id: 'request', permission: 'read' } }];
  const f = fixture(tasks, interactions);
  await f.settle();
  const row = () => f.flatten().find(n => n.tag === 'details' && n.dataset.id === 1);
  const edit = () => row().children[1].children.find(n => n.tag === 'details');
  const input = () => edit().querySelectorAll('input')[0];
  edit().open = true;
  input().value = 'Unsent title';
  input().focus();
  input().setSelectionRange(3, 5);
  const comment = () => row().children[1].children.find(n => n.tag === 'form').querySelectorAll('textarea')[0];
  comment().value = 'Unsent comment';
  await f.tick();
  assert.equal(f.document.activeElement, input(), 'unchanged response does not replace focused field');
  interactions.length = 0;
  tasks[0].description = 'Updated outside the browser';
  await f.tick();
  assert.equal(f.flatten().some(n => n.textContent === 'Allow once'), false);
  assert.equal(f.list.children[1].children[1], row());
  assert.equal(row().open, true);
  assert.equal(edit().open, true);
  assert.equal(input().value, 'Unsent title');
  assert.equal(comment().value, 'Unsent comment');
  assert.equal(f.document.activeElement, input());
  assert.equal(input().selectionStart, 3);
  assert.equal(input().selectionEnd, 5);
  assert.equal(edit().querySelectorAll('textarea')[0].value, 'Updated outside the browser');
});

test('optional multiselect can clear its default and submit an explicit empty array', async () => {
  const f = fixture([task(1, 'Running', 'Form task')], [{ taskId: 1, type: 'form', sessionId: 'session', request: { id: 'request', fields: [{ key: 'choices', type: 'multiselect', options: [{ label: 'A', value: 'a' }], default: ['a'] }] } }]);
  await f.settle();
  const nodes = f.flatten();
  const checkbox = nodes.find(n => n.type === 'checkbox');
  assert.equal(checkbox.checked, true);
  checkbox.checked = false;
  nodes.find(n => n.tag === 'form' && n.children.some(c => c.textContent === 'Submit form')).onsubmit({ preventDefault() {} });
  await f.settle();
  assert.deepEqual(JSON.parse(f.calls.find(c => c.method === 'POST').body).decision, { type: 'answer', answer: { choices: [] } });
});

test('inactive fields are disabled and untouched multiselects are omitted while cleared drafts survive refresh', async () => {
  const tasks = [task(1, 'Running', 'Form task')];
  const options = [{ label: 'A', value: 'a' }];
  const f = fixture(tasks, [{ taskId: 1, type: 'form', sessionId: 'session', request: { id: 'request', fields: [
    { key: 'show', type: 'boolean' },
    { key: 'count', type: 'integer', when: [{ key: 'show', op: 'eq', value: true }] },
    { key: 'untouched', type: 'multiselect', options },
    { key: 'cleared', type: 'multiselect', options },
  ] } }]);
  await f.settle();
  const form = () => f.flatten().find(n => n.tag === 'form' && n.children.some(c => c.textContent === 'Submit form'));
  const groups = () => form().children.filter(n => n.tag === 'fieldset');
  const input = index => groups()[index].querySelectorAll('input')[0];
  assert.equal(groups()[1].hidden, true);
  assert.equal(groups()[1].disabled, true);
  input(0).checked = true;
  form().oninput({ target: input(0) });
  assert.equal(groups()[1].disabled, false);
  input(1).value = '1.5';
  input(1).valueAsNumber = 1.5;
  input(0).checked = false;
  form().oninput({ target: input(0) });
  assert.equal(groups()[1].disabled, true);
  input(3).checked = true;
  form().oninput({ target: input(3) });
  input(3).checked = false;
  form().oninput({ target: input(3) });
  tasks[0].description = 'Updated';
  await f.tick();
  assert.equal(groups()[1].disabled, true);
  form().onsubmit({ preventDefault() {} });
  await f.settle();
  assert.deepEqual(JSON.parse(f.calls.find(c => c.method === 'POST').body).decision, { type: 'answer', answer: { cleared: [] } });
});

test('malformed or unsupported form is dismissible without blocking other requests or tasks', async () => {
  const f = fixture([task(1, 'Running', 'Form task'), task(2, 'Inbox', 'Other')], [
    { taskId: 1, type: 'form', sessionId: 'session', request: { id: 'bad', fields: [null] } },
    { taskId: 1, type: 'form', sessionId: 'session', request: { id: 'unsupported', fields: [{ key: 'data', type: 'unknown' }] } },
    { taskId: 1, type: 'permission', sessionId: 'session', request: { id: 'valid', permission: 'read' } },
  ]);
  await f.settle();
  const nodes = f.flatten();
  assert.equal(nodes.filter(n => n.textContent === 'Dismiss').length, 2);
  assert.equal(nodes.filter(n => n.textContent === 'Submit form').length, 0);
  assert.equal(nodes.filter(n => n.textContent === 'Allow once').length, 1);
  assert.equal(nodes.some(n => n.textContent === 'Other'), true);
});

test('refresh preserves pending native answer drafts and deliberately collapsed rows', async () => {
  const tasks = [task(1, 'Running', 'Question'), task(2, 'Running', 'Permission')];
  const interactions = [
    { taskId: 1, type: 'question', sessionId: 'session', request: { id: 'question', questions: [{ header: 'Pick', options: [{ label: 'A' }], multiple: true }] } },
    { taskId: 2, type: 'permission', sessionId: 'session', request: { id: 'permission', permission: 'read' } },
  ];
  const f = fixture(tasks, interactions);
  await f.settle();
  const row = () => f.flatten().find(n => n.tag === 'details' && n.dataset.id === 1);
  const controls = () => row().children[1].children.find(n => n.className === 'request').querySelectorAll('input');
  controls()[0].checked = true;
  controls()[1].value = 'Unsent custom answer';
  row().open = false;
  interactions.pop();
  await f.tick();
  assert.equal(row().open, false);
  assert.equal(controls()[0].checked, true);
  assert.equal(controls()[1].value, 'Unsent custom answer');
  assert.equal(f.flatten().some(n => n.textContent === 'Allow once'), false);
});

test('Add, comment and Save preserve edits made while the write is pending and Save patches only dirty fields', async () => {
  const tasks = [task(1, 'Inbox', 'Original')];
  let receipt;
  const f = fixture(tasks, [], () => (receipt = Promise.withResolvers()).promise);
  await f.settle();
  const form = title => f.flatten().find(n => n.tag === 'form' && n.children.some(c => c.textContent === title));
  const submit = node => node.onsubmit({ preventDefault() {} });
  const title = () => form('Save changes').querySelectorAll('input')[0];
  const comment = () => form('Post comment').querySelectorAll('textarea')[0];
  const addTitle = f.add.elements.title;
  addTitle.value = 'First';
  submit(f.add);
  await f.settle();
  addTitle.value = 'Second';
  receipt.resolve({ ok: true });
  await f.settle();
  assert.equal(addTitle.value, 'Second');
  comment().value = 'First comment';
  submit(form('Post comment'));
  await f.settle();
  comment().value = 'Second comment';
  tasks[0].comments.push({ text: 'First comment' });
  receipt.resolve({ ok: true });
  await f.settle();
  assert.equal(comment().value, 'Second comment');
  title().value = 'First edit';
  tasks[0].description = 'CLI changed this';
  submit(form('Save changes'));
  await f.settle();
  assert.deepEqual(JSON.parse(f.calls.find(c => c.method === 'PATCH').body), { title: 'First edit' });
  title().value = 'Second edit';
  tasks[0].title = 'First edit';
  receipt.resolve({ ok: true });
  await f.settle();
  assert.equal(title().value, 'Second edit');
  assert.equal(form('Save changes').querySelectorAll('textarea')[0].value, 'CLI changed this');
});

test('busy native requests keep multiline answer drafts until settlement', async () => {
  const tasks = [task(1, 'Running', 'Form task')];
  const interactions = [{ taskId: 1, type: 'form', sessionId: 'session', request: { id: 'form', fields: [{ key: 'text', type: 'string' }] } }];
  const f = fixture(tasks, interactions);
  await f.settle();
  const box = () => f.flatten().find(n => n.className === 'request');
  const input = () => box().querySelectorAll('textarea')[0];
  assert.ok(input(), 'unrestricted string supports multiline answers');
  input().value = 'First line\nSecond line';
  interactions[0].busy = true;
  await f.tick();
  assert.equal(box().disabled, true);
  assert.equal(input().value, 'First line\nSecond line');
  delete interactions[0].busy;
  await f.tick();
  assert.equal(box().disabled, false);
  assert.equal(input().value, 'First line\nSecond line');
  box().querySelectorAll('form')[0].onsubmit({ preventDefault() {} });
  await f.settle();
  assert.deepEqual(JSON.parse(f.calls.find(c => c.method === 'POST').body).decision, { type: 'answer', answer: { text: 'First line\nSecond line' } });
});

test('Save captures values before a pending poll can replace the form', async () => {
  const tasks = [task(1, 'Inbox', 'Original')];
  const f = fixture(tasks, [], (_path, options) => {
    Object.assign(tasks[0], JSON.parse(options.body));
    return { ok: true };
  });
  await f.settle();
  const form = () => f.flatten().find(n => n.tag === 'form' && n.children.some(c => c.textContent === 'Save changes'));
  const title = () => form().querySelectorAll('input')[0];
  const poll = f.holdRead();
  const polling = f.tick();
  tasks[0].description = 'CLI edit';
  title().value = 'Submitted title';
  form().onsubmit({ preventDefault() {} });
  title().value = 'Original';
  poll.resolve();
  await polling;
  await f.settle();
  assert.equal(tasks[0].title, 'Submitted title');
  assert.equal(title().value, 'Original');
  assert.equal(form().querySelectorAll('textarea')[0].value, 'CLI edit');
});
