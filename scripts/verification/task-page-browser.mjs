// Run with CHROME_BIN=/path/to/chrome node scripts/verification/task-page-browser.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskPage } from '../../src/task-page.mjs';

async function regression() {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const waitFor = async (predicate, attempts = 100) => {
    for (let index = 0; index < attempts; index++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Page did not refresh');
  };
  const form = () => document.querySelector('.request form');
  const groups = () => form().querySelectorAll('fieldset');
  const input = index => groups()[index].querySelector('input');
  check(location.pathname === '/', 'Entry token URL must be replaced before the UI loads');
  check(!document.documentElement.innerHTML.includes('a'.repeat(64)), 'Session credential must be removed from DOM');
  await waitFor(() => document.querySelector('#row-1'));
  check(!document.querySelector('#row-2'), 'Inbox must be absent from the note list');
  check(document.querySelector('.needs #row-1'), 'Pending form belongs in Needs you');
  document.querySelector('#row-1').click();
  await waitFor(() => form());
  check(document.querySelector('.description').textContent.includes('<img>'), 'Untrusted description must remain literal text');
  check(!document.querySelector('.description img') && !document.querySelector('a[href^="javascript:"]'), 'Unsafe markup and links must not render');
  check(document.querySelector('a[href="https://example.com/result"]')?.rel.includes('noopener'), 'Recorded links must open safely');
  check(input(1).matches(':disabled'), 'Initially inactive integer must be disabled');
  input(0).click();
  await waitFor(() => !input(1).matches(':disabled'));
  input(1).value = '1.5';
  input(1).dispatchEvent(new Event('input', { bubbles: true }));
  check(!form().checkValidity(), 'Active fractional integer must fail browser validation');
  groups()[0].querySelectorAll('input')[1].click();
  await waitFor(() => groups()[1].hidden && input(1).matches(':disabled'));
  check(groups()[1].hidden && input(1).matches(':disabled'), 'Inactive integer must be hidden and disabled');
  check(form().checkValidity(), 'Hidden fractional integer must not block browser validation');
  input(3).click();
  await waitFor(() => input(3).checked);
  input(3).click();
  await waitFor(() => !input(3).checked);
  input(4).click();
  await waitFor(() => !input(4).checked);
  await fetch('/fixture-refresh', { method: 'POST' });
  await waitFor(() => document.querySelector('h1').textContent.includes('Updated'), 150);
  check(input(1).value === '1.5' && input(1).matches(':disabled'), 'Hidden invalid draft must survive refresh without blocking submission');
  form().querySelector('button').click();
  await waitFor(() => !form());
  document.querySelector('a.back').click();
  await waitFor(() => document.querySelector('#row-1'));
  check(!document.querySelector('.needs #row-1'), 'Settled task must leave Needs you');
  const open = async id => {document.querySelector(`#row-${id}`).click(); await waitFor(() => document.querySelector('.request'));};
  const button = text => [...document.querySelectorAll('.request button')].find(node => node.textContent.trim() === text);
  const back = async () => {document.querySelector('a.back').click(); await waitFor(() => document.querySelector('#row-1'));};
  await open(3);
  await waitFor(() => form());
  form().querySelector('input[type=checkbox]').click();
  button('Submit answers').click();
  await waitFor(() => !form());
  await back();
  await open(4);
  button('Allow once').click();
  await waitFor(() => !document.querySelector('.request'));
  await back();
  await open(5);
  check(document.querySelector('.request').textContent.includes('cannot be answered'), 'Malformed form must remain dismissible');
  button('Dismiss').click();
  await waitFor(() => !document.querySelector('.request'));
  await back();
  await open(6);
  const multiline = form().querySelector('textarea');
  multiline.value = 'First line\nSecond line';
  multiline.dispatchEvent(new Event('input', {bubbles:true}));
  await fetch('/fixture-busy',{method:'POST'});
  await waitFor(() => multiline.matches(':disabled'), 150);
  check(multiline.value === 'First line\nSecond line', 'Busy native form retains unsent multiline draft');
  await fetch('/fixture-settle',{method:'POST'});
  await waitFor(() => !document.querySelector('.request'),150);
  check(!performance.getEntriesByType('resource').some(resource => !resource.name.startsWith(location.origin)), 'No runtime external assets');
  await fetch('/fixture-complete', {method:'POST'});
}

const options = [{ label: 'A', value: 'a' }];
const tasks = [{ id: 1, title: 'Fixture task', status: 'Running', description: '<img>', history: [], comments: [], resultLinks: ['javascript:alert(1)', 'https://example.com/result'] }, { id: 2, title: 'Inbox fixture', status: 'Inbox', history: [], comments: [] }, ...[3, 4, 5, 6].map(id => ({id, title: `Fixture ${id}`, status: 'Running', history: [], comments: []}))];
const interactions = [{ taskId: 1, type: 'form', sessionId: 'fixture-session', request: {
  id: 'fixture-request', fields: [
    { key: 'show', type: 'boolean' },
    { key: 'count', type: 'integer', when: [{ key: 'show', op: 'eq', value: true }] },
    { key: 'untouched', type: 'multiselect', options },
    { key: 'cleared', type: 'multiselect', options },
    { key: 'defaulted', type: 'multiselect', options, default: ['a'] },
  ],
} },
  {taskId:3, type:'question', sessionId:'fixture-session', request:{id:'question',questions:[{header:'Pick', question:'Which?', options:[{label:'A'},{label:'B'}], multiple:true, custom:false}]}},
  {taskId:4, type:'permission', sessionId:'fixture-session', request:{id:'permission',permission:'read'}},
  {taskId:5, type:'form', sessionId:'fixture-session', request:{id:'malformed',fields:[null]}},
  {taskId:6, type:'form', sessionId:'fixture-session', request:{id:'multiline',fields:[{key:'text',type:'string'}]}},
];
const page = taskPage('a'.repeat(64)).replace('</body>', `<script>(${regression.toString()})().catch(error => fetch('/fixture-error', {method:'POST', body:error.message}));</script></body>`);
const profile = await mkdtemp(join(tmpdir(), 'pipa-task-browser-'));
const { promise, resolve, reject } = Promise.withResolvers();
const submissions = [];
const server = createServer(async (req, res) => {
  if (req.url === '/open/fixture') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" }).end(page);
  } else if (req.url === '/api/tasks') {
    if (req.headers.authorization !== `Bearer ${'a'.repeat(64)}`) { res.writeHead(401).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ tasks, interactions }));
  } else if (req.url === '/fixture-refresh') {
    tasks[0].title = 'Updated fixture task';
    res.end();
  } else if (req.url === '/fixture-busy') {
    interactions.find(item => item.taskId === 6).busy = true;
    res.end();
  } else if (req.url === '/fixture-settle') {
    interactions.splice(interactions.findIndex(item => item.taskId === 6), 1);
    res.end();
  } else if (req.url === '/fixture-complete') {
    res.end();
    resolve(submissions);
  } else if (/^\/api\/tasks\/\d+\/interactions$/.test(req.url) || req.url === '/fixture-error') {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end();
    if (req.url === '/fixture-error') reject(new Error(body));
    else {
      if (req.headers.authorization !== `Bearer ${'a'.repeat(64)}`) reject(new Error('Missing browser session'));
      submissions.push(JSON.parse(body));
      const id = Number(req.url.split('/')[3]);
      interactions.splice(interactions.findIndex(item => item.taskId === id), 1);
    }
  } else res.writeHead(404).end();
});
let chrome;
const timeout = setTimeout(() => reject(new Error('Browser regression timed out')), 30000);
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const executable = process.env.CHROME_BIN || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
  chrome = spawn(executable, ['--headless', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, `http://127.0.0.1:${server.address().port}/open/fixture`], { stdio: 'ignore' });
  chrome.once('error', reject);
  chrome.once('exit', code => reject(new Error('Chrome exited: ' + code)));
  assert.deepEqual(await promise, [{
    type: 'form', sessionId: 'fixture-session', requestId: 'fixture-request',
    decision: { type: 'answer', answer: { show: false, cleared: [], defaulted: [] } },
  },
    {type:'question', sessionId:'fixture-session', requestId:'question', decision:{type:'answer',answers:[['A']]}},
    {type:'permission', sessionId:'fixture-session', requestId:'permission', decision:{type:'reply',reply:'once'}},
    {type:'form', sessionId:'fixture-session', requestId:'malformed', decision:{type:'reject'}},
  ]);
  console.log('PASS: isolated browser form validation, native permissions/questions, refresh and exact submission');
} finally {
  clearTimeout(timeout);
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    chrome.kill();
    await once(chrome, 'exit');
  }
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
