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
  const waitFor = async (predicate) => {
    for (let index = 0; index < 100; index++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Page did not refresh');
  };
  const form = () => document.querySelector('.request form');
  const groups = () => form().querySelectorAll('fieldset');
  const input = index => groups()[index].querySelector('input');
  await waitFor(() => form());
  check(input(1).matches(':disabled'), 'Initially inactive integer must be disabled');
  input(0).click();
  check(!input(1).matches(':disabled'), 'Active integer must be enabled');
  input(1).value = '1.5';
  input(1).dispatchEvent(new Event('input', { bubbles: true }));
  check(!form().checkValidity(), 'Active fractional integer must fail browser validation');
  groups()[0].querySelectorAll('input')[1].click();
  check(groups()[1].hidden && input(1).matches(':disabled'), 'Inactive integer must be hidden and disabled');
  check(form().checkValidity(), 'Hidden fractional integer must not block browser validation');
  input(3).click();
  input(3).click();
  input(4).click();
  await fetch('/fixture-refresh', { method: 'POST' });
  document.getElementById('refresh').click();
  await waitFor(() => document.querySelector('summary').textContent.includes('Updated'));
  check(input(1).value === '1.5' && input(1).matches(':disabled'), 'Hidden invalid draft must survive refresh without blocking submission');
  form().querySelector('button').click();
}

const options = [{ label: 'A', value: 'a' }];
const tasks = [{ id: 1, title: 'Fixture task', status: 'Running' }];
const interactions = [{ taskId: 1, type: 'form', sessionId: 'fixture-session', request: {
  id: 'fixture-request', fields: [
    { key: 'show', type: 'boolean' },
    { key: 'count', type: 'integer', when: [{ key: 'show', op: 'eq', value: true }] },
    { key: 'untouched', type: 'multiselect', options },
    { key: 'cleared', type: 'multiselect', options },
    { key: 'defaulted', type: 'multiselect', options, default: ['a'] },
  ],
} }];
const page = taskPage().replace('</body>', `<script>(${regression.toString()})().catch(error => fetch('/fixture-error', {method:'POST', body:error.message}));</script></body>`);
const profile = await mkdtemp(join(tmpdir(), 'pipa-task-browser-'));
const { promise, resolve, reject } = Promise.withResolvers();
const server = createServer(async (req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
  } else if (req.url === '/api/tasks') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ tasks, interactions }));
  } else if (req.url === '/fixture-refresh') {
    tasks[0].title = 'Updated fixture task';
    res.end();
  } else if (req.url === '/api/tasks/1/interactions' || req.url === '/fixture-error') {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end();
    if (req.url === '/fixture-error') reject(new Error(body));
    else resolve(body);
  } else res.writeHead(404).end();
});
let chrome;
const timeout = setTimeout(() => reject(new Error('Browser regression timed out')), 20000);
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const executable = process.env.CHROME_BIN || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
  chrome = spawn(executable, ['--headless', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore' });
  chrome.once('error', reject);
  chrome.once('exit', code => reject(new Error('Chrome exited: ' + code)));
  assert.deepEqual(JSON.parse(await promise), {
    type: 'form', sessionId: 'fixture-session', requestId: 'fixture-request',
    decision: { type: 'answer', answer: { show: false, cleared: [], defaulted: [] } },
  });
  console.log('PASS: isolated browser form validation, refresh and exact submission');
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
