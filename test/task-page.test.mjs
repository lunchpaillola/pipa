import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { taskPage } from '../src/task-page.mjs';

test('packaged task page is self-contained and only entry pages inject a browser session', () => {
  const page = taskPage();
  assert.match(page, /<title>Pipa tasks<\/title>/);
  assert.match(page, /<div id="root"><\/div>/);
  assert.match(page, /<script type="module">/);
  assert.match(page, /<style>/);
  assert.doesNotMatch(page, /<(?:script|link)\b[^>]*(?:src|href)=/i);
  const session = 'a'.repeat(64);
  assert.ok(!page.includes(session));
  const entry = taskPage(session);
  const script = entry.match(/<head><script>(.*?)<\/script>/s)[1];
  const steps = [];
  vm.runInNewContext(script, {
    history: { replaceState: (...args) => steps.push(args) },
    sessionStorage: { setItem: (...args) => steps.push(args) },
    document: { currentScript: { remove: () => steps.push('removed') } },
  });
  assert.deepEqual(steps, [[null, '', '/'], ['pipa-task-session', session], 'removed']);
  assert.equal(entry.replace(`<script>${script}</script>`, ''), page);
  assert.throws(() => taskPage('invalid'), /Invalid task browser session/);
});
