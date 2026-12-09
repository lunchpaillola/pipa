import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startDispatchEndpoint, dispatchBatch, requestTask } from "../src/dispatch.mjs";
import { createTaskService } from "../src/task-service.mjs";
import { createTaskStore } from "../src/tasks.mjs";
import { acquireInstanceLock, pipaPaths } from "../src/state.mjs";

const cli = fileURLToPath(new URL("../bin/pipa.mjs", import.meta.url));
const run = promisify(execFile);

async function fixture(t, real = false) {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-task-cli-"));
  const paths = pipaPaths(home);
  const release = await acquireInstanceLock(paths.lock);
  const calls = [];
  const file = path.join(paths.directory, "tasks.json");
  const service = real ? createTaskService(createTaskStore(file)) : null;
  const stop = await startDispatchEndpoint(async (batch) => batch, release.identity.generation, paths, async (input, context) => {
    calls.push({ input, context });
    return service ? service.task(input, context) : { id: 1 };
  });
  t.after(async () => { await stop(); await service?.close(); await release(); await rm(home, { recursive: true, force: true }); });
  const endpoint = JSON.parse(await readFile(path.join(paths.directory, "dispatch.json"), "utf8"));
  const post = (body, token = endpoint.token) => fetch(`http://127.0.0.1:${endpoint.port}/tasks`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  return { home, paths, calls, post, endpoint, service, file };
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

test("real task CLI persists session claims and clears links with useful validation errors", async (t) => {
  const { home, service, file } = await fixture(t, true);
  const invoke = async (...args) => {
    const { stdout } = await run(process.execPath, [cli, "task", ...args, "--json"], { env: { ...process.env, PIPA_HOME: home, PIPA_TASK_RUN_REF: "" } });
    return JSON.parse(stdout).result;
  };
  const rejects = (args, message) => assert.rejects(invoke(...args), error => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).error.message, message);
    return true;
  });
  await rejects(["add", "--title", "A", "--status", "secret-invalid"], "New task status must be Inbox or Ready.");
  const task = await invoke("add", "--title", "A", "--status", "Ready", "--result-link", "https://example.com");
  const id = String(task.id);
  await rejects(["edit", id, "--status", "secret-invalid"], "Invalid task status.");
  await rejects(["edit", id, "--clear-result-links", "--result-link", "https://example.org"], "Use either --result-link or --clear-result-links.");
  assert.deepEqual((await invoke("show", id)).resultLinks, ["https://example.com"]);
  assert.deepEqual((await invoke("edit", id, "--clear-result-links")).resultLinks, []);
  const claimed = await invoke("claim", "next", "--run-ref", service.reference("ses_real"));
  assert.equal(claimed.id, task.id);
  assert.equal(claimed.status, "Running");
  assert.equal(claimed.sessionId, "ses_real");
  const persisted = await createTaskStore(file).show(task.id);
  assert.deepEqual(persisted, claimed);
  assert.equal(persisted.history.at(-1).sessionId, "ses_real");
});

test("real CLI imports legacy snapshot and pages Done without truncating list or losing claims", async (t) => {
  const { home, service, file } = await fixture(t, true);
  const make = (id, status, at, extra = {}) => ({
    id, title: `Legacy ${id}`, description: "Retained", category: null, source: null, resultLinks: ["https://example.com"],
    status, owner: null, sessionId: null, createdAt: at, updatedAt: "2026-12-01T00:00:00.000Z",
    comments: [{ text: "prior feedback", author: "profile owner", at }],
    history: [{ action: "add", status: "Inbox", at }, { action: "status", from: "Inbox", status, at }], ...extra,
  });
  const older = make(4, "Done", "2026-08-01T00:00:00.000Z");
  const newer = make(2, "Done", "2026-09-01T00:00:00.000Z");
  const claimAt = "2026-10-01T00:00:00.000Z";
  const running = make(8, "Running", claimAt, { sessionId: "ses_legacy", history: [
    { action: "add", status: "Ready", at: claimAt },
    { action: "claim", from: "Ready", status: "Running", sessionId: "ses_legacy", owner: null, at: claimAt },
  ] });
  const ready = make(6, "Ready", "2026-10-02T00:00:00.000Z");
  const original = JSON.stringify({ nextId: 19, tasks: [older, ready, running, newer] });
  await writeFile(file, original, { mode: 0o600 });
  const invoke = async (...args) => JSON.parse((await run(process.execPath, [cli, "task", ...args, "--json"],
    { env: { PATH: process.env.PATH, HOME: home, PIPA_HOME: home, PIPA_TASK_RUN_REF: "" } })).stdout).result;
  assert.deepEqual(await invoke("list"), [ready, older, running, newer]);
  assert.deepEqual(await invoke("list", "--done", "--limit", "1"), [newer]);
  assert.deepEqual(await invoke("list", "--done", "--limit", "1", "--offset", "1"), [older]);
  const claimed = await invoke("claim", "next", "--run-ref", service.reference("ses_real"));
  assert.equal(claimed.id, ready.id);
  assert.equal(claimed.sessionId, "ses_real");
  assert.equal((await invoke("add", "--title", "Next")).id, 19);
  assert.equal(await readFile(file, "utf8"), original);
  const replacement = createTaskStore(file);
  assert.deepEqual(await replacement.show(running.id), running);
  assert.deepEqual(await replacement.show(ready.id), claimed);
  assert.equal((await replacement.list()).length, 5);
});
