import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createTaskStore } from "../src/tasks.mjs";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pipa-tasks-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, "tasks.json");
}

test("concurrent adds and claims serialize, including named vs next", async (t) => {
  const store = createTaskStore(await fixture(t));
  assert.equal(await store.claim(null, "session-a"), null);
  const tasks = await Promise.all([store.add({ title: "One", status: "Ready" }), store.add({ title: "Two", status: "Ready" })]);
  assert.deepEqual(tasks.map((task) => task.id), [1, 2]);
  const claims = await Promise.allSettled([store.claim(null, "session-a"), store.claim(1, "session-b")]);
  assert.equal(claims[0].value.sessionId, "session-a");
  assert.equal(claims[1].status, "rejected");
  const remaining = await Promise.all([store.claim(null, "session-c"), store.claim(null, "session-d")]);
  assert.equal(remaining[0].id, 2);
  assert.equal(remaining[1], null);
  assert.equal((await store.show(1)).history.filter((event) => event.action === "claim").length, 1);
});

test("edit, Ready order, comments, review, completion and reopening keep history", async (t) => {
  const file = await fixture(t);
  const store = createTaskStore(file);
  const one = await store.add({ title: "One", status: "Ready" });
  const two = await store.add({ title: "Two", status: "Ready" });
  await store.edit(two.id, { position: 1, description: "Details", category: "ops", source: "https://example.com" });
  assert.deepEqual((await store.list()).map((task) => task.id), [2, 1]);
  await assert.rejects(store.edit(one.id, { status: "Running" }), /claim/i);
  await assert.rejects(store.claim(one.id, ""), /session/i);
  assert.equal((await store.claim(null, "session-a")).id, 2);
  await assert.rejects(store.edit(two.id, { position: 1 }), /Ready/);
  await store.comment(two.id, { text: "Feedback" });
  await store.edit(two.id, { status: "Review", resultLinks: ["https://example.com/result"] });
  await store.edit(two.id, { status: "Done" });
  await store.edit(two.id, { status: "Ready" });
  assert.deepEqual((await store.list()).map((task) => task.id), [1, 2]);
  const task = await store.show(two.id);
  assert.equal(task.description, "Details");
  assert.equal(task.sessionId, null);
  assert.equal(task.comments[0].text, "Feedback");
  assert.deepEqual(task.history.filter((event) => event.status).map((event) => event.status), ["Ready", "Running", "Review", "Done", "Ready"]);
  assert.equal(task.history.find((event) => event.action === "claim").sessionId, "session-a");
  assert.deepEqual(task.resultLinks, ["https://example.com/result"]);
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test("a replacement process reads claim state without replaying work", async (t) => {
  const file = await fixture(t);
  const module = new URL("../src/tasks.mjs", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    const { createTaskStore } = await import(${JSON.stringify(module)});
    const store = createTaskStore(${JSON.stringify(file)});
    await store.add({ title: "Durable", status: "Ready" });
    await store.claim(null, "session-previous");
  `]);
  const store = createTaskStore(file);
  assert.equal(await store.claim(null, "new-session"), null);
  const task = await store.show(1);
  assert.equal(task.status, "Running");
  assert.equal(task.sessionId, "session-previous");
  assert.equal(task.history.length, 2);
  assert.equal((await store.add({ title: "Later" })).id, 2);
});

test("failed writes do not acknowledge, commit or poison subsequent operations", async (t) => {
  const file = await fixture(t);
  const { writePrivateJson } = await import("../src/state.mjs");
  let fail = true;
  const store = createTaskStore(file, async (...args) => {
    if (fail) throw new Error("disk error");
    await writePrivateJson(...args);
  });
  await assert.rejects(store.add({ title: "Lost", status: "Ready" }), /disk error/);
  assert.deepEqual(await store.list(), []);
  fail = false;
  assert.equal((await store.add({ title: "Saved", status: "Ready" })).id, 1);
  fail = true;
  await assert.rejects(store.claim(null, "session-a"), /disk error/);
  assert.equal((await store.show(1)).status, "Ready");
  fail = false;
  assert.equal((await store.claim(null, "session-b")).sessionId, "session-b");
});

test("invalid inputs and corrupt storage fail without overwriting data", async (t) => {
  const file = await fixture(t);
  const store = createTaskStore(file);
  await assert.rejects(store.add({ title: " " }), /title/i);
  await assert.rejects(store.show(99), /not found/i);
  await assert.rejects(store.add({ title: "One", status: "Running" }), /status/i);
  await store.add({ title: "One", status: "Ready" });
  await assert.rejects(store.edit(1, { sessionId: "fake" }), /sessionId/);
  await assert.rejects(store.edit(1, { position: 2 }), /position/i);
  await assert.rejects(store.comment(1, { text: "" }), /text/i);
  const valid = JSON.parse(await readFile(file, "utf8"));
  const second = await store.add({ title: "Second", status: "Ready" });
  const legacy = JSON.parse(await readFile(file, "utf8"));
  legacy.readyOrder = [second.id, 1];
  for (const bad of ["{", "{}", '{"nextId":1,"tasks":[],"readyOrder":[99]}',
    JSON.stringify(legacy),
    JSON.stringify({ ...valid, tasks: [valid.tasks[0], valid.tasks[0]] }),
    JSON.stringify({ ...valid, tasks: [{ ...valid.tasks[0], status: "Running" }] }),
    JSON.stringify({ ...valid, tasks: [{ ...valid.tasks[0], sessionId: "unexpected" }] })]) {
    await writeFile(file, bad);
    await assert.rejects(store.list(), /Could not read Pipa tasks/);
    await assert.rejects(store.add({ title: "Never" }), /Could not read Pipa tasks/);
    assert.equal(await readFile(file, "utf8"), bad);
  }
});


test("Inbox captures work; explicit Ready add commits once and Inbox promotion appends", async (t) => {
  const file = await fixture(t);
  const { writePrivateJson } = await import("../src/state.mjs");
  let writes = 0;
  const store = createTaskStore(file, async (...args) => {
    writes++;
    await writePrivateJson(...args);
  });
  const remembered = await store.add({ title: "Remembered" });
  assert.equal(remembered.status, "Inbox");
  assert.equal(await store.claim(null, "session-a"), null);
  await assert.rejects(store.claim(remembered.id, "session-a"), /not Ready/);
  await assert.rejects(store.edit(remembered.id, { position: 1 }), /Ready/);
  const approved = await store.add({ title: "Approved", status: "Ready" });
  assert.equal(approved.status, "Ready");
  assert.equal(writes, 2);
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(persisted).sort(), ["nextId", "tasks"]);
  assert.deepEqual(persisted.tasks.map((task) => task.status), ["Inbox", "Ready"]);
  assert.deepEqual(approved.history.map((event) => event.status), ["Ready"]);
  await store.edit(remembered.id, { status: "Ready" });
  assert.deepEqual((await store.list()).map((task) => task.id), [approved.id, remembered.id]);
  assert.equal((await store.claim(null, "session-a")).id, approved.id);
});

test("Ready positions preserve other tasks' relative order and persist across reload", async (t) => {
  const file = await fixture(t);
  const store = createTaskStore(file);
  await store.add({ title: "A", status: "Ready" });
  await store.add({ title: "B" });
  await store.add({ title: "C", status: "Ready" });
  await store.add({ title: "D" });
  await store.add({ title: "E", status: "Ready" });
  await store.edit(1, { position: 3 });
  await store.edit(5, { position: 1 });
  assert.deepEqual((await createTaskStore(file).list()).map((task) => task.id), [5, 3, 1, 2, 4]);
  await store.edit(2, { status: "Ready", position: 2 });
  assert.deepEqual((await store.list()).map((task) => task.id), [5, 2, 3, 1, 4]);
  assert.equal((await store.claim(3, "named")).id, 3);
  assert.equal((await store.claim(null, "next")).id, 5);
  assert.equal((await store.claim(null, "next-again")).id, 2);
});

test("manual owner claim is distinct from verified native session and survives reload", async (t) => {
  const file = await fixture(t);
  const store = createTaskStore(file);
  const task = await store.add({ title: "Manual", status: "Ready" });
  await assert.rejects(store.claim(task.id, { owner: "" }), /owner/i);
  await assert.rejects(store.claim(task.id, { owner: "Lola", sessionId: "fake" }), /owner/i);
  const claimed = await store.claim(task.id, { owner: "Lola" });
  assert.equal(claimed.status, "Running");
  assert.equal(claimed.sessionId, null);
  assert.equal(claimed.owner, "Lola");
  assert.equal(claimed.history.at(-1).owner, "Lola");
  assert.equal(claimed.history.at(-1).sessionId, null);
  assert.deepEqual(await createTaskStore(file).show(task.id), claimed);
  await store.edit(task.id, { status: "Ready" });
  const native = await store.claim(task.id, "session-real");
  assert.equal(native.owner, null);
  assert.equal(native.sessionId, "session-real");
  assert.equal(native.history.filter((event) => event.action === "claim")[0].owner, "Lola");
});

test("runtime thread receipt survives Done but cannot attach to a newer claim", async t => {
  const file = await fixture(t);
  const store = createTaskStore(file);
  await store.add({ title: "Receipt", status: "Ready" });
  const claimed = await store.claim(1, "ses_1");
  const key = "slack:C1:1.0";
  const index = claimed.history.length - 1;
  await store.retainThread(1, claimed.sessionId, index, key);
  await store.edit(1, { status: "Done" });
  const replacement = createTaskStore(file);
  assert.equal((await replacement.show(1)).slackThreadKey, key);
  await replacement.edit(1, { status: "Ready" });
  await replacement.claim(1, claimed.sessionId);
  assert.equal(await replacement.retainThread(1, claimed.sessionId, index, key), null);
  assert.equal((await replacement.show(1)).slackThreadKey, undefined);
});
