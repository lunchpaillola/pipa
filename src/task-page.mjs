import { readFileSync } from 'node:fs';

// The browser session is separate from the owner dispatch credential. The
// packaged UI is static; only the entry request injects the browser session.
export function taskPage(session) {
  const page = readFileSync(new URL('./task-ui/bundle.html', import.meta.url), 'utf8');
  if (!session) return page;
  if (!/^[0-9a-f]{64}$/.test(session)) throw new Error('Invalid task browser session.');
  return page.replace('<head>', `<head><script>(function(session){history.replaceState(null,'','/');sessionStorage.setItem('pipa-task-session',session);document.currentScript.remove();})(${JSON.stringify(session)});</script>`);
}
