import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const require = createRequire(import.meta.url);
if (process.platform !== 'darwin' && !process.env.CHROME_BIN) throw new Error('Set CHROME_BIN to the Chrome executable path.');
execFileSync(process.execPath, [fileURLToPath(new URL('scripts/build-task-ui.mjs', root)), '--check'], { stdio: 'inherit' });
const dist = await mkdtemp(join(tmpdir(), 'pipa-task-ui-'));
try {
  await copyFile(new URL('src/task-ui/bundle.html', root), join(dist, 'index.html'));
  execFileSync(process.execPath, [fileURLToPath(new URL('scripts/verification/task-ui-native.cjs', root))], {
    stdio: 'inherit',
    env: { ...process.env, TASK_UI_DIST: dist, PLAYWRIGHT_MODULE: require.resolve('playwright') },
  });
} finally {
  await rm(dist, { recursive: true, force: true });
}
