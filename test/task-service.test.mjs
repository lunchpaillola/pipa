import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTaskService } from "../src/task-service.mjs";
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
