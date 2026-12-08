import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startDispatchEndpoint, dispatchBatch, requestTask } from "../src/dispatch.mjs";
import { acquireInstanceLock, pipaPaths } from "../src/state.mjs";

const cli = fileURLToPath(new URL("../bin/pipa.mjs", import.meta.url));
const run = promisify(execFile);

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-task-cli-"));
  const paths = pipaPaths(home);
  const release = await acquireInstanceLock(paths.lock);
  const calls = [];
  const stop = await startDispatchEndpoint(async (batch) => batch, release.identity.generation, paths, async (input, context) => {
    calls.push({ input, context });
    return { id: 1 };
  });
  t.after(async () => { await stop(); await release(); await rm(home, { recursive: true, force: true }); });
  const endpoint = JSON.parse(await readFile(path.join(paths.directory, "dispatch.json"), "utf8"));
  const post = (body, token = endpoint.token) => fetch(`http://127.0.0.1:${endpoint.port}/tasks`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  return { home, paths, calls, post, endpoint };
}

test("owner route shares auth but not dispatch payload cap or session authority", async (t) => {
  const { calls, post, paths, endpoint } = await fixture(t);
  assert.equal((await post({ action: "list" }, "invalid")).status, 404);
  assert.equal((await post({ action: "claim", id: 1, sessionId: "ses_forged" })).status, 400);
  assert.equal((await post({ action: "edit", id: 1, input: { sessionId: "ses_forged" } })).status, 400);
  assert.equal((await post({ action: "comment", id: 1, input: { text: "hi", author: "forged" } })).status, 400);
  const description = "x".repeat(1024 * 1024 + 1);
  assert.equal((await post({ action: "add", input: { title: "Large", description } })).status, 200);
  assert.equal(calls[0].input.input.description, description);
  assert.deepEqual(calls[0].context, { actor: "owner" });
  assert.equal((await post({ action: "claim", id: null, runRef: "opaque-reference" })).status, 200);
  assert.deepEqual(calls[1].context, { actor: "owner", runRef: "opaque-reference" });
  assert.deepEqual(await dispatchBatch('[{"prompt":"existing"}]', paths), [{ prompt: "existing" }]);
  await assert.rejects(dispatchBatch(JSON.stringify([{ prompt: description }]), paths), /exceeds 1 MiB/u);
  assert.equal((await fetch(`http://127.0.0.1:${endpoint.port}/`, { method: "POST", headers: { authorization: `Bearer ${endpoint.token}` }, body: JSON.stringify({ action: "list" }) })).status, 400);
  await writeFile(path.join(paths.directory, "dispatch.json"), JSON.stringify({ ...endpoint, generation: "stale" }));
  await assert.rejects(requestTask({ action: "list" }, paths), /No active dispatch endpoint/u);
  assert.equal(calls.length, 2);
});

test("external task CLI sends each command to the live owner endpoint", async (t) => {
  const { home, calls, endpoint } = await fixture(t);
  const invoke = (...args) => run(process.execPath, [cli, "task", ...args], { env: { ...process.env, PIPA_HOME: home, PIPA_TASK_RUN_REF: "" } });
  for (const args of [["add", "--title", "A", "--description", "Multiline\ntext", "--status", "Ready"], ["list"], ["show", "1"], ["edit", "1", "--status", "Review", "--result-link", "https://example.com"], ["claim", "next", "--run-ref", "opaque"], ["comment", "1", "--text", "feedback"]]) {
    const { stdout } = await invoke(...args, "--json");
    assert.deepEqual(JSON.parse(stdout), { ok: true, result: { id: 1 } });
    assert.ok(!stdout.includes(endpoint.token));
  }
  assert.deepEqual(calls.map(({ input }) => input), [
    { action: "add", input: { title: "A", description: "Multiline\ntext", status: "Ready" } }, { action: "list" }, { action: "show", id: 1 },
    { action: "edit", id: 1, input: { status: "Review", resultLinks: ["https://example.com"] } }, { action: "claim", id: null }, { action: "comment", id: 1, input: { text: "feedback" } },
  ]);
  assert.deepEqual(calls[4].context, { actor: "owner", runRef: "opaque" });
  await assert.rejects(invoke("claim", "1", "--session-id", "ses_fake", "--json"), (error) => error.code === 1 && JSON.parse(error.stdout).ok === false);
  assert.equal(calls.length, 6);
  const { stdout } = await run(process.execPath, [cli, "task", "claim", "1"], { env: { ...process.env, PIPA_HOME: home, PIPA_TASK_RUN_REF: "environment-reference" } });
  assert.ok(!stdout.includes("environment-reference"));
  assert.deepEqual(calls[6], { input: { action: "claim", id: 1 }, context: { actor: "owner", runRef: "environment-reference" } });
});
