import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { createTaskStore } from "../src/tasks.mjs";

const databasePath = (file) => file.replace(/\.json$/u, ".sqlite");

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

test("independent processes cannot both claim the same Ready task", { timeout: 10000 }, async (t) => {
  const file = await fixture(t);
  const store = createTaskStore(file);
  await store.add({ title: "Contended", status: "Ready" });
  const module = new URL("../src/tasks.mjs", import.meta.url).href;
  const run = promisify(execFile);
  const contenders = ["session-a", "session-b"].map((session) => run(process.execPath, ["--input-type=module", "-e", `
    const { createTaskStore } = await import(${JSON.stringify(module)});
    const gate = new Promise(resolve => process.stdin.once("data", resolve));
    console.log("ready");
    await gate;
    try {
      const task = await createTaskStore(${JSON.stringify(file)}).claim(1, ${JSON.stringify(session)});
      console.log(JSON.stringify({ task }));
    } catch (error) { console.log(JSON.stringify({ error: error.message })); }
  `], { timeout: 8000 }));
  // Release both independent stores together; neither shares the parent's mutation queue.
  await Promise.all(contenders.map(({ child }) => once(child.stdout, "data")));
  for (const { child } of contenders) child.stdin.end("go");
  const results = (await Promise.all(contenders)).map(({ stdout }) => JSON.parse(stdout.trim().split("\n").at(-1)));
  const winners = results.filter((result) => result.task);
  assert.equal(winners.length, 1);
  assert.equal(results.find((result) => result.error)?.error, "Task 1 is not Ready.");
  const saved = await store.show(1);
  assert.deepEqual(saved, winners[0].task);
  assert.equal(saved.history.filter((event) => event.action === "claim").length, 1);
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
  if (process.platform !== "win32") assert.equal((await stat(databasePath(file))).mode & 0o777, 0o600);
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
  const store = createTaskStore(file);
  assert.deepEqual(await store.list(), []);
  const db = new DatabaseSync(databasePath(file));
  try {
    db.exec("CREATE TRIGGER fail_add BEFORE UPDATE ON task_metadata BEGIN SELECT RAISE(ABORT, 'disk error'); END");
    await assert.rejects(store.add({ title: "Lost", status: "Ready" }), /disk error/);
    assert.deepEqual(await store.list(), []);
    db.exec("DROP TRIGGER fail_add");
    assert.equal((await store.add({ title: "Saved", status: "Ready" })).id, 1);
    db.exec("CREATE TRIGGER fail_claim BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'disk error'); END");
    await assert.rejects(store.claim(null, "session-a"), /disk error/);
    assert.equal((await store.show(1)).status, "Ready");
    db.exec("DROP TRIGGER fail_claim");
    assert.equal((await store.claim(null, "session-b")).sessionId, "session-b");
  } finally { db.close(); }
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
  const valid = { nextId: 2, tasks: [await store.show(1)] };
  const second = await store.add({ title: "Second", status: "Ready" });
  const legacy = { nextId: 3, tasks: [await store.show(1), second] };
  legacy.readyOrder = [second.id, 1];
  for (const bad of ["{", "{}", '{"nextId":1,"tasks":[],"readyOrder":[99]}',
    JSON.stringify(legacy),
    JSON.stringify({ ...valid, tasks: [valid.tasks[0], valid.tasks[0]] }),
    JSON.stringify({ ...valid, tasks: [{ ...valid.tasks[0], status: "Running" }] }),
    JSON.stringify({ ...valid, tasks: [{ ...valid.tasks[0], sessionId: "unexpected" }] })]) {
    const badFile = await fixture(t);
    await writeFile(badFile, bad);
    const badStore = createTaskStore(badFile);
    await assert.rejects(badStore.list(), /Could not read Pipa tasks/);
    await assert.rejects(badStore.add({ title: "Never" }), /Could not read Pipa tasks/);
    assert.equal(await readFile(badFile, "utf8"), bad);
    await writeFile(badFile, JSON.stringify(valid));
    assert.deepEqual(await badStore.list(), valid.tasks);
  }
  const corruptFile = await fixture(t);
  await writeFile(databasePath(corruptFile), "not a database");
  await assert.rejects(createTaskStore(corruptFile).list());
  assert.equal(await readFile(databasePath(corruptFile), "utf8"), "not a database");
});


test("Inbox captures work; explicit Ready add commits once and Inbox promotion appends", async (t) => {
  const file = await fixture(t);
  const store = createTaskStore(file);
  const remembered = await store.add({ title: "Remembered" });
  assert.equal(remembered.status, "Inbox");
  assert.equal(await store.claim(null, "session-a"), null);
  await assert.rejects(store.claim(remembered.id, "session-a"), /not Ready/);
  await assert.rejects(store.edit(remembered.id, { position: 1 }), /Ready/);
  const approved = await store.add({ title: "Approved", status: "Ready" });
  assert.equal(approved.status, "Ready");
  assert.deepEqual((await createTaskStore(file).list()).map((task) => task.status), ["Ready", "Inbox"]);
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
  const associated = await store.show(1);
  assert.deepEqual(associated.history, claimed.history);
  assert.equal(associated.updatedAt, claimed.updatedAt);
  await store.edit(1, { status: "Done" });
  const replacement = createTaskStore(file);
  assert.equal((await replacement.show(1)).slackThreadKey, key);
  await replacement.edit(1, { status: "Ready" });
  await replacement.claim(1, claimed.sessionId);
  assert.equal(await replacement.retainThread(1, claimed.sessionId, index, key), null);
  assert.equal((await replacement.show(1)).slackThreadKey, undefined);
});
test("legacy import retains exact records and next ID; Done pages use completion not edits", async (t) => {
  const file = await fixture(t);
  const make = (id, status, at) => ({ id, title: `Task ${id}`, description: "", category: null, source: null,
    resultLinks: [], status, sessionId: null, owner: null, createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z", comments: [{ text: "retained", at }],
    history: [{ action: "add", status: "Inbox", at: "2026-01-01T00:00:00.000Z" },
      { action: "status", from: "Inbox", status, at }] });
  const legacy = { nextId: 20, tasks: [make(8, "Ready", "2026-01-02T00:00:00.000Z"),
    make(4, "Done", "2026-02-01T00:00:00.000Z"), make(2, "Done", "2026-03-01T00:00:00.000Z")] };
  const linked = legacy.tasks[1];
  linked.sessionId = "ses_legacy";
  linked.slackThreadKey = "slack:C1:1.0";
  linked.history = [
    { action: "add", status: "Ready", at: linked.createdAt },
    { action: "claim", from: "Ready", status: "Running", sessionId: linked.sessionId, owner: null, at: linked.createdAt },
    { action: "status", from: "Running", status: "Done", at: "2026-02-01T00:00:00.000Z" },
  ];
  const original = JSON.stringify(legacy, null, 2);
  await writeFile(file, original, { mode: 0o600 });
  const store = createTaskStore(file);
  assert.deepEqual(await store.list(), legacy.tasks);
  assert.deepEqual(await store.listDone({ limit: 1 }), [legacy.tasks[2]]);
  assert.deepEqual(await store.listDone({ limit: 1, offset: 1 }), [legacy.tasks[1]]);
  await store.comment(4, { text: "later comment" });
  assert.equal((await store.listDone({ limit: 1 }))[0].id, 2);
  assert.equal((await store.add({ title: "New" })).id, 20);
  assert.equal(await readFile(file, "utf8"), original);
  assert.equal((await createTaskStore(file).show(20)).title, "New");
  assert.equal((await createTaskStore(file).show(linked.id)).slackThreadKey, linked.slackThreadKey);
  await store.edit(2, { status: "Review" });
  assert.deepEqual((await store.listDone()).map((task) => task.id), [4]);
  await store.edit(2, { status: "Done" });
  assert.deepEqual((await store.listDone()).map((task) => task.id), [2, 4]);
  await assert.rejects(store.listDone({ limit: 101 }), /Invalid Done page/);
  await assert.rejects(store.listDone({ offset: -1 }), /Invalid Done page/);
  await store.edit(linked.id, { status: "Ready" });
  const reclaimed = await store.claim(linked.id, linked.sessionId);
  assert.equal(await store.retainThread(linked.id, linked.sessionId, 1, linked.slackThreadKey), null);
  assert.equal(reclaimed.slackThreadKey, undefined);
});

test("process killed during actual migration rolls back and reimports the unchanged snapshot", async (t) => {
  const file = await fixture(t);
  const seed = createTaskStore(await fixture(t));
  const task = await seed.add({ title: "Interrupted import", status: "Ready" });
  const original = JSON.stringify({ nextId: 9, tasks: [task] });
  await writeFile(file, original, { mode: 0o600 });
  const module = new URL("../src/tasks.mjs", import.meta.url).href;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", `
    const { DatabaseSync } = await import("node:sqlite");
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      const result = exec.call(this, sql);
      if (sql === "PRAGMA user_version = 1") process.kill(process.pid, "SIGKILL");
      return result;
    };
    const { createTaskStore } = await import(${JSON.stringify(module)});
    await createTaskStore(${JSON.stringify(file)}).list();
  `], { stdio: "pipe" }), (error) => error.signal === "SIGKILL" || (process.platform === "win32" && error.status !== 0));
  if (process.platform !== "win32") {
    assert.equal((await stat(databasePath(file))).mode & 0o777, 0o600);
    assert.equal((await stat(`${databasePath(file)}-journal`)).mode & 0o777, 0o600);
  }
  assert.equal(await readFile(file, "utf8"), original);
  const store = createTaskStore(file);
  assert.deepEqual(await store.list(), [task]);
  assert.equal((await store.add({ title: "Next" })).id, 9);
  assert.equal((await createTaskStore(file).list()).length, 2);
  assert.equal(await readFile(file, "utf8"), original);
});

test("migration failure after inserting valid rows commits neither the schema nor a partial import", async (t) => {
  const file = await fixture(t);
  const seed = createTaskStore(await fixture(t));
  const ready = await seed.add({ title: "Ready first", status: "Ready" });
  const second = await seed.add({ title: "Completed second" });
  const done = await seed.edit(second.id, { status: "Done" });
  const valid = { nextId: 10, tasks: [ready, done] };
  const invalid = JSON.stringify({ ...valid, tasks: [ready, { ...done, history: second.history }] });
  await writeFile(file, invalid, { mode: 0o600 });
  const store = createTaskStore(file);
  await assert.rejects(store.list(), /no valid completion timestamp/);
  assert.equal(await readFile(file, "utf8"), invalid);
  const db = new DatabaseSync(databasePath(file));
  try {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema").get().count, 0);
  } finally { db.close(); }
  await writeFile(file, JSON.stringify(valid));
  assert.deepEqual(await store.list(), valid.tasks);
  assert.equal((await store.add({ title: "Next" })).id, 10);
});

test("Done query defaults to a bounded page without changing full list or show", async (t) => {
  const file = await fixture(t);
  const seed = createTaskStore(await fixture(t));
  const task = await seed.add({ title: "Completed" });
  const done = await seed.edit(task.id, { status: "Done" });
  const tasks = Array.from({ length: 120 }, (_, i) => ({ ...done, id: i + 1 }));
  await writeFile(file, JSON.stringify({ nextId: 121, tasks }));
  const store = createTaskStore(file);
  const first = await store.listDone();
  assert.equal(first.length, 50);
  assert.equal(first[0].id, 120);
  assert.equal(first.at(-1).id, 71);
  assert.equal((await store.listDone({ limit: 100, offset: 50 })).length, 70);
  assert.equal((await store.list()).length, 120);
  assert.deepEqual(await store.show(1), tasks[0]);
  const db = new DatabaseSync(databasePath(file));
  try {
    const donePlan = db.prepare("EXPLAIN QUERY PLAN SELECT body FROM tasks WHERE status = 'Done' ORDER BY completed DESC, id DESC LIMIT ? OFFSET ?")
      .all(1, 0).map((row) => row.detail).join("\n");
    assert.match(donePlan, /USING INDEX tasks_done/u);
    assert.doesNotMatch(donePlan, /TEMP B-TREE/u);
    const readyPlan = db.prepare("EXPLAIN QUERY PLAN SELECT body FROM tasks WHERE status = 'Ready' ORDER BY position LIMIT 1")
      .all().map((row) => row.detail).join("\n");
    assert.match(readyPlan, /USING INDEX tasks_status_order/u);
    assert.doesNotMatch(readyPlan, /TEMP B-TREE/u);
  } finally { db.close(); }
});
