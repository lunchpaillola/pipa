import { randomBytes } from "node:crypto";
import { startTaskView } from "./task-view.mjs";

async function closeWithinBudget(close) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(close),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Task sharing cleanup timed out.")), 5000); }),
    ]);
  } finally { clearTimeout(timer); }
}

// The owner runtime owns a separate task-only listener and the process-scoped forward.
export async function shareTaskView(taskView, publish, {
  signal,
  createClient = async () => (await import("@opentunnel/client")).create(),
}) {
  const startup = new AbortController();
  const stopped = Promise.withResolvers();
  let view, client, connection;
  const stop = () => {
    view?.revoke();
    stopped.resolve();
    if (!connection) startup.abort();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) return;
    view = await startTaskView(undefined, taskView, { shared: true });
    if (signal.aborted) return;
    client = await createClient();
    if (signal.aborted) return;
    const name = randomBytes(16).toString("hex");
    connection = await client.tunnel.connect({
      profile: "pipa-task-share",
      routes: { [name]: `127.0.0.1:${view.port}` },
      signal: startup.signal,
      onRouteConflict: "fail",
    });
    const closed = connection.closed.then(() => undefined, () => undefined);
    if (!signal.aborted) {
      const url = new URL(connection.urls[name]);
      if (url.protocol !== "https:" || !url.hostname.startsWith(`${name}.`) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid share URL.");
      view.publish(url.origin);
      publish(url.href);
    }
    await Promise.race([closed, stopped.promise]);
    if (!signal.aborted) throw new Error("Tunnel stopped unexpectedly.");
  } catch {
    if (!signal.aborted) throw new Error("Task sharing failed.");
  } finally {
    // Revoke browser sessions immediately; keep the port reserved until the forward closes.
    view?.revoke();
    let detached = !client;
    let cleanupFailed = false;
    try {
      if (connection) { await closeWithinBudget(() => connection.close()); detached = true; }
    } catch { cleanupFailed = true; }
    try {
      if (client) await closeWithinBudget(() => client.dispose());
      detached = true;
    } catch { cleanupFailed = true; }
    try {
      if (detached) await view?.stop();
      // If the SDK cannot confirm teardown, never let this target port be reassigned.
      else view?.reserveUntilExit();
    } finally {
      signal.removeEventListener("abort", stop);
    }
    if (cleanupFailed) throw new Error("Task sharing cleanup failed.");
  }
}
