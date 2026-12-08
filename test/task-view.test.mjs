import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { get } from 'node:http';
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
  assert.equal(entry.status, 303);
  const cookie = entry.headers.get('set-cookie').split(';')[0];
  assert.match(entry.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(entry.headers.get('set-cookie'), /SameSite=Strict/i);
  const send = (route, method = 'GET', body, headers = {}) => fetch(origin + route, {
    method, headers: { cookie, ...(body === undefined ? {} : { origin, 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal((await fetch(origin + '/api/tasks')).status, 404);
  assert.equal((await fetch(origin + '/api/tasks', { headers: { authorization: `Bearer ${endpoint.token}` } })).status, 404);
  const wrongHost = await new Promise((resolve, reject) => get(origin + '/api/tasks', { headers: { host: 'example.invalid', cookie } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  assert.equal(wrongHost, 404);
  assert.equal((await send('/api/tasks', 'GET', undefined, { origin: 'https://elsewhere.invalid' })).status, 403);
  assert.match(await (await send('/')).text(), /Pipa tasks/);
  assert.equal((await send('/api/tasks', 'POST', { title: 'A' }, { origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await send('/api/tasks', 'POST', { title: 'A' }, { origin: 'null' })).status, 403);
  assert.equal((await send('/api/tasks', 'POST', { title: 'A', status: 'Ready' })).status, 400);
  assert.equal((await send('/api/tasks', 'POST', { title: 'A' })).status, 200);
  assert.equal((await send('/api/tasks/1', 'PATCH', { status: 'Ready' })).status, 200);
  assert.equal((await send('/api/tasks/1', 'PATCH', { status: 'Running' })).status, 400);
  assert.equal((await send('/api/tasks/1/comments', 'POST', { text: 'note' })).status, 200);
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
  await writeFile(path.join(paths.directory, 'dispatch.json'), JSON.stringify({ ...endpoint, generation: 'stale' }));
  await assert.rejects(taskCli(['open'], io, () => assert.fail('must not open')), /No active dispatch endpoint/);
  await stop();
  await assert.rejects(fetch(origin + '/api/tasks'));
});
