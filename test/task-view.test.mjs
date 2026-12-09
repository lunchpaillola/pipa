import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { constants } from 'node:buffer';
import { get, request } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { startDispatchEndpoint, requestTaskView } from '../src/dispatch.mjs';
import { acquireInstanceLock, pipaPaths } from '../src/state.mjs';
import { createTaskStore } from '../src/tasks.mjs';
import { taskCli } from '../src/task-cli.mjs';
import { createTaskService } from '../src/task-service.mjs';

test('task view is lazy, restricted to authenticated local browser operations and stops with the owner', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pipa-task-view-'));
  const paths = pipaPaths(home);
  const release = await acquireInstanceLock(paths.lock);
  const store = createTaskStore(path.join(paths.directory, 'tasks.json'));
  const { task } = createTaskService(store);
  await task({ action: 'add', input: { title: 'A', status: 'Ready' } }, { actor: 'owner' });
  await task({ action: 'comment', id: 1, input: { text: 'note' } }, { actor: 'owner' });
  let pending = true;
  let replies = 0;
  const stop = await startDispatchEndpoint(() => assert.fail('never dispatch'), release.identity.generation, paths, task, {
    list: async () => ({ tasks: await store.list(), interactions: pending ? [{ taskId: 1, type: 'permission', sessionId: 'ses_test', request: { id: 'per_test' } }] : [] }),
    reply: async (id, input) => {
      if (!pending || id !== 1 || input.requestId !== 'per_test') throw new Error('stale');
      pending = false;
      replies++;
    },
  });
  t.after(async () => { await stop(); await release(); await rm(home, { recursive: true, force: true }); });
  const endpoint = JSON.parse(await readFile(path.join(paths.directory, 'dispatch.json'), 'utf8'));
  assert.equal((await fetch(`http://127.0.0.1:${endpoint.port}/task-view`, { method: 'POST' })).status, 404);
  const [{ url }, { url: second }] = await Promise.all([requestTaskView(paths), requestTaskView(paths)]);
  const origin = new URL(url).origin;
  assert.equal(new URL(second).origin, origin);
  assert.equal(new URL(url).hostname, '127.0.0.1');
  assert.ok(!url.includes(endpoint.token));
  const entry = await fetch(url, { redirect: 'manual' });
  assert.equal(entry.status, 200);
  assert.equal(entry.headers.get('set-cookie'), null);
  assert.equal(entry.headers.get('cache-control'), 'no-store');
  assert.equal(entry.headers.get('referrer-policy'), 'no-referrer');
  const credential = (await entry.text()).match(/\}\)\("([0-9a-f]{64})"\);<\/script>/)[1];
  const authorization = `Bearer ${credential}`;
  const send = (route, method = 'GET', body, headers = {}) => fetch(origin + route, {
    method, headers: { authorization, ...(body === undefined ? {} : { origin, 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal((await fetch(origin + '/api/tasks')).status, 404);
  assert.equal((await fetch(origin + '/api/tasks', { headers: { authorization: `Bearer ${endpoint.token}` } })).status, 404);
  const wrongHost = await new Promise((resolve, reject) => get(origin + '/api/tasks', { headers: { host: 'example.invalid', authorization } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  assert.equal(wrongHost, 404);
  assert.equal((await send('/api/tasks', 'GET', undefined, { origin: 'https://elsewhere.invalid' })).status, 403);
  const cleanPage = await (await fetch(origin + '/')).text();
  assert.match(cleanPage, /Pipa tasks/);
  assert.ok(!cleanPage.includes(credential));
  assert.equal((await send('/api/tasks', 'GET', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const oversized = await new Promise((resolve, reject) => {
    request(origin + '/api/tasks/1/interactions', { method: 'POST', headers: { authorization, origin, 'content-type': 'application/json', 'content-length': constants.MAX_STRING_LENGTH + 1 } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(oversized, 413);
  assert.equal((await send('/api/tasks/1/interactions', 'POST', {}, { origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await send('/api/tasks/1/interactions', 'POST', {}, { origin: 'null' })).status, 403);
  assert.equal((await send('/api/tasks/1/interactions', 'POST', {})).status, 400);
  assert.equal((await send('/api/tasks', 'POST', { title: 'A' })).status, 404);
  assert.equal((await send('/api/tasks/1', 'PATCH', { status: 'Done' })).status, 404);
  assert.equal((await send('/api/tasks/1/comments', 'POST', { text: 'note' })).status, 404);
  assert.equal((await send('/api/tasks/1/claim', 'POST', {})).status, 404);
  assert.equal((await send('/', 'POST', [])).status, 404);
  const snapshot = await (await send('/api/tasks')).json();
  assert.equal(snapshot.tasks[0].status, 'Ready');
  assert.equal(snapshot.tasks[0].comments[0].text, 'note');
  assert.equal(snapshot.interactions.length, 1);
  const reply = { type: 'permission', sessionId: 'ses_test', requestId: 'per_test', decision: { type: 'reply', reply: 'once' } };
  assert.equal((await send('/api/tasks/1/interactions', 'POST', reply)).status, 200);
  assert.equal((await send('/api/tasks/1/interactions', 'POST', reply)).status, 409);
  assert.equal(replies, 1);
  assert.deepEqual((await (await send('/api/tasks')).json()).interactions, []);
  const previousHome = process.env.PIPA_HOME;
  process.env.PIPA_HOME = home;
  t.after(() => { if (previousHome === undefined) delete process.env.PIPA_HOME; else process.env.PIPA_HOME = previousHome; });
  let opened;
  let output = '';
  const io = { output: { write: text => { output += text; } } };
  await taskCli(['open'], io, async value => { opened = value; });
  assert.equal(new URL(opened).origin, origin);
  assert.ok(!output.includes(opened));
  await assert.rejects(taskCli(['open', '--run-ref', 'ignored'], io, () => assert.fail('must not open')), /Usage/);
  await taskCli(['open'], io, async () => { throw new Error('no browser'); });
  assert.ok(output.includes(opened));
  if (process.platform !== 'win32') {
    const run = promisify(execFile);
    const cli = fileURLToPath(new URL('../bin/pipa.mjs', import.meta.url));
    const launcher = path.join(home, process.platform === "darwin" ? "open" : "xdg-open");
    const invoke = () => run(process.execPath, [cli, "task", "open"], {
      env: { ...process.env, PIPA_HOME: home, PATH: home },
    });
    await writeFile(launcher, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    assert.equal((await invoke()).stdout, "Opened the local task view.\n");
    await writeFile(launcher, "#!/bin/sh\nexit 1\n");
    const failed = await invoke();
    assert.match(failed.stdout, /^Could not open the browser\. Open this private local link: http:\/\/127\.0\.0\.1:/u);
    await writeFile(launcher, "#!/bin/sh\nkill -TERM $$\n");
    assert.match((await invoke()).stdout, /^Could not open the browser\./u);
    await rm(launcher);
    assert.match((await invoke()).stdout, /^Could not open the browser\./u);
  }
  await writeFile(path.join(paths.directory, 'dispatch.json'), JSON.stringify({ ...endpoint, generation: 'stale' }));
  await assert.rejects(taskCli(['open'], io, () => assert.fail('must not open')), /No active dispatch endpoint/);
  await stop();
  await assert.rejects(fetch(origin + '/api/tasks'));
});
