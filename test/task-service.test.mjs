import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTaskService, taskSigningKey } from "../src/task-service.mjs";
import { createTaskStore } from "../src/tasks.mjs";

test("task run references attach distinct session histories without authorizing callers", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "task-service-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = createTaskStore(path.join(home, "tasks.json"));
  const service = createTaskService(store);
  const call = (action, fields, runRef) => service.task({ action, ...fields }, { actor: "owner", runRef });
  for (const title of ["alpha", "beta"]) await call("add", { input: { title, status: "Ready" } });
  const a = service.reference("session-a"), b = service.reference("session-b");
  await assert.rejects(service.task({ action: "claim" }, { runRef: a }), /owner/);
  await assert.rejects(call("claim", {}, a.replace("session-a", "session-b")), /stale/);
  const results = await Promise.all([call("claim", {}, a), call("claim", {}, b)]);
  assert.deepEqual(results.map(({ sessionId }) => sessionId), ["session-a", "session-b"]);
  assert.notEqual(results[0].id, results[1].id);
  const update = await call("comment", { id: results[1].id, input: { text: "report ready" } }, b);
  assert.equal(update.comments[0].author, "session-b");
  await assert.rejects(createTaskService(store).task({ action: "list" }, { actor: "owner", runRef: a }), /stale/);
});

test("profile replacement retains attribution and stopping drains accepted mutations", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "task-replace-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "task-key.json");
  const wait = Promise.withResolvers();
  const service = createTaskService({ add: () => wait.promise }, await taskSigningKey(file));
  const ref = service.reference("continued-session");
  const pending = service.task({ action: "add" }, { actor: "owner", runRef: ref });
  const closed = service.close();
  await assert.rejects(service.task({ action: "add" }, { actor: "owner" }), /stopping/);
  let drained = false;
  closed.then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  wait.resolve("written");
  assert.equal(await pending, "written");
  await closed;
  const replacement = createTaskService({ claim: (_, session) => session }, await taskSigningKey(file));
  assert.equal(await replacement.task({ action: "claim" }, { actor: "owner", runRef: ref }), "continued-session");
});

test("shutdown drains accepted SQLite task mutations before replacement reads them", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "task-service-drain-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "tasks.json");
  const service = createTaskService(createTaskStore(file));
  const context = { actor: "owner" };
  const pending = [
    service.task({ action: "add", input: { title: "Queued", status: "Ready" } }, context),
    service.task({ action: "claim", id: null }, context),
  ];
  await service.close();
  await assert.rejects(service.task({ action: "list" }, context), /stopping/);
  const [, claim] = await Promise.all(pending);
  assert.deepEqual(await createTaskStore(file).show(claim.id), claim);
  assert.equal(claim.status, "Running");
});
