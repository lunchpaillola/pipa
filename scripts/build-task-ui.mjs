import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = new URL('../src/task-ui/', import.meta.url);
const result = await build({
  configFile: fileURLToPath(new URL('vite.config.mjs', root)),
  build: { write: false, rollupOptions: { output: { inlineDynamicImports: true } } },
});
const [{ output }] = Array.isArray(result) ? result : [result];
const html = output.find(file => file.fileName === 'index.html');
const script = output.find(file => file.type === 'chunk');
const css = output.find(file => file.fileName.endsWith('.css'));
assert.ok(html && script && css && output.length === 3, 'Task UI must be a single HTML page with one JS and one CSS asset.');
assert.equal(script.imports.length + script.dynamicImports.length, 0, 'Task UI cannot load runtime dependencies.');
const page = String(html.source)
  .replace(/<script[^>]+src="[^"]+"[^>]*><\/script>/, () => `<script type="module">${script.code.replace(/<\/script/gi, '<\\/script')}</script>`)
  .replace(/<link[^>]+rel="stylesheet"[^>]*>/, () => `<style>${String(css.source).replace(/<\/style/gi, '<\\/style')}</style>`);
assert.ok(!/<(?:script|link)\b[^>]*(?:src|href)=/i.test(page), 'Task UI cannot load external scripts or styles.');
const destination = new URL('bundle.html', root);
if (process.argv.includes('--check')) {
  assert.equal(page, await readFile(destination, 'utf8'), 'Task UI bundle is stale; run npm run build:task-ui.');
} else {
  await writeFile(destination, page);
}
