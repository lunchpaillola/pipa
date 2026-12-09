import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { pipaPaths } from "./state.mjs";

const statuses = ["Inbox", "Ready", "Running", "Review", "Done"];
const fields = ["title", "description", "category", "source", "resultLinks"];
const nonempty = (value) => typeof value === "string" && Boolean(value.trim());
const nullableText = (value) => value === null || typeof value === "string";
const validLinks = (value) => Array.isArray(value) && value.every(nonempty);

function checkFields(input, allowed) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected task fields.");
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new Error(`Invalid task field: ${key}.`);
    if ((key === "title" && !nonempty(input[key])) || (key === "description" && typeof input[key] !== "string")
      || (["category", "source"].includes(key) && !nullableText(input[key])) || (key === "resultLinks" && !validLinks(input[key]))) {
      throw new Error(`Invalid task ${key}.`);
    }
  }
}

function loadTasks(file) {
  try {
    const state = JSON.parse(readFileSync(file, "utf8"));
    if (!state || !Array.isArray(state.tasks) || !Number.isSafeInteger(state.nextId) || state.nextId < 1) throw new Error("invalid task state");
    if (Object.hasOwn(state, "readyOrder")) throw new Error("unsupported legacy Ready order");
    const ids = new Set();
    for (const task of state.tasks) {
      if (!task || !Number.isSafeInteger(task.id) || task.id < 1 || task.id >= state.nextId || ids.has(task.id)
        || !statuses.includes(task.status) || !nonempty(task.title) || typeof task.description !== "string"
        || !nullableText(task.category) || !nullableText(task.source) || !validLinks(task.resultLinks)
        || !Array.isArray(task.comments) || !Array.isArray(task.history) || !task.history.length
        || !nonempty(task.createdAt) || !nonempty(task.updatedAt)
        || !(task.sessionId === null || nonempty(task.sessionId)) || !(task.owner === null || nonempty(task.owner))
        || (task.sessionId !== null && task.owner !== null)
        || (task.status === "Running" && task.sessionId === null && task.owner === null)
        || (["Inbox", "Ready"].includes(task.status) && (task.sessionId !== null || task.owner !== null))) throw new Error("invalid task record");
      ids.add(task.id);
    }
    return state;
  } catch (error) {
    if (error?.code === "ENOENT") return { nextId: 1, tasks: [] };
    throw new Error(`Could not read Pipa tasks: ${error.message}`);
  }
}

function findTask(db, id) {
  const row = db.prepare("SELECT body FROM tasks WHERE id = ?").get(id);
  if (!row) throw new Error(`Task ${id} not found.`);
  return JSON.parse(row.body);
}

function record(task, event) {
  task.updatedAt = new Date().toISOString();
  task.history.push({ ...event, at: task.updatedAt });
}

function completion(task) {
  if (task.status !== "Done") return null;
  const event = task.history.findLast((entry) => entry?.action === "status" && entry.status === "Done");
  const at = Date.parse(event?.at);
  if (!Number.isFinite(at)) throw new Error(`Task ${task.id} has no valid completion timestamp.`);
  return at;
}

function saveTask(db, task) {
  db.prepare("UPDATE tasks SET body = ?, completed = ? WHERE id = ?").run(JSON.stringify(task), completion(task), task.id);
}

function appendPosition(db) {
  return db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS position FROM tasks").get().position;
}

function insertTask(db, task, position) {
  db.prepare("INSERT INTO tasks (id, position, body, completed) VALUES (?, ?, ?, ?)")
    .run(task.id, position, JSON.stringify(task), completion(task));
}

function initialize(db, legacy) {
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version === 1) return;
  if (version !== 0 || db.prepare("SELECT name FROM sqlite_schema LIMIT 1").get()) throw new Error("Unsupported Pipa task database.");
  const state = loadTasks(legacy);
  db.exec(`
    CREATE TABLE task_metadata (next_id INTEGER NOT NULL CHECK(next_id > 0));
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY CHECK(id > 0),
      position INTEGER NOT NULL CHECK(position > 0),
      body TEXT NOT NULL CHECK(json_valid(body) AND json_extract(body, '$.id') = id),
      status TEXT GENERATED ALWAYS AS (json_extract(body, '$.status')) STORED NOT NULL
        CHECK(status IN ('Inbox', 'Ready', 'Running', 'Review', 'Done')),
      completed INTEGER CHECK((status = 'Done') = (completed IS NOT NULL))
    );
    CREATE INDEX tasks_order ON tasks(position);
    CREATE INDEX tasks_status_order ON tasks(status, position);
    CREATE INDEX tasks_done ON tasks(status, completed DESC, id DESC) WHERE status = 'Done';
  `);
  db.prepare("INSERT INTO task_metadata VALUES (?)").run(state.nextId);
  for (const [index, task] of state.tasks.entries()) insertTask(db, task, index + 1);
  db.exec("PRAGMA user_version = 1");
}

// Keep JSON untouched as a pre-migration recovery snapshot; SQLite owns all subsequent writes.
export function createTaskStore(file = path.join(pipaPaths().directory, "tasks.json")) {
  const database = file.replace(/\.json$/u, ".sqlite");
  if (database === file) throw new Error("Expected a legacy JSON task path.");
  let tail = Promise.resolve();
  function run(operation) {
    const result = tail.then(async () => {
      const { DatabaseSync } = await import("node:sqlite");
      mkdirSync(path.dirname(database), { recursive: true, mode: 0o700 });
      try { closeSync(openSync(database, "wx", 0o600)); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      if (!lstatSync(database).isFile()) throw new Error("Invalid Pipa task database file.");
      if (process.platform !== "win32") chmodSync(database, 0o600);
      const db = new DatabaseSync(database);
      try {
        db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
        initialize(db, file);
        const value = operation(db);
        db.exec("COMMIT");
        return value;
      } finally {
        // Closing an uncommitted connection rolls back both migration and task changes.
        db.close();
      }
    });
    tail = result.catch(() => undefined);
    return result;
  }
  return {
    add(input) {
      return run((db) => {
        checkFields(input, [...fields, "status"]);
        if (Object.hasOwn(input, "status") && !["Inbox", "Ready"].includes(input.status)) throw new Error("New task status must be Inbox or Ready.");
        if (!nonempty(input.title)) throw new Error("A task title is required.");
        const id = db.prepare("SELECT next_id FROM task_metadata").get().next_id;
        if (!Number.isSafeInteger(id + 1)) throw new Error("Task ID range exhausted.");
        const task = {
          id, description: "", category: null, source: null, resultLinks: [], ...input,
          status: input.status ?? "Inbox", sessionId: null, owner: null, createdAt: new Date().toISOString(), comments: [], history: [],
        };
        record(task, { action: "add", status: task.status });
        insertTask(db, task, appendPosition(db));
        db.prepare("UPDATE task_metadata SET next_id = ?").run(id + 1);
        return task;
      });
    },
    list() {
      return run((db) => db.prepare("SELECT body FROM tasks ORDER BY status != 'Ready', position").all().map((row) => JSON.parse(row.body)));
    },
    listDone({ limit = 50, offset = 0 } = {}) {
      return run((db) => {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid Done page.");
        return db.prepare("SELECT body FROM tasks WHERE status = 'Done' ORDER BY completed DESC, id DESC LIMIT ? OFFSET ?")
          .all(limit, offset).map((row) => JSON.parse(row.body));
      });
    },
    show(id) {
      return run((db) => findTask(db, id));
    },
    edit(id, input) {
      return run((db) => {
        checkFields(input, [...fields, "status", "position"]);
        const task = findTask(db, id);
        const { status, position, ...changes } = input;
        if (Object.hasOwn(input, "status")) {
          if (!statuses.includes(status)) throw new Error("Invalid task status.");
          if (status === "Running") throw new Error("Use claim to move a task to Running.");
        }
        const nextStatus = status ?? task.status;
        if (Object.hasOwn(input, "position") && nextStatus !== "Ready") throw new Error("Only Ready tasks can be reordered.");
        if (nextStatus !== task.status) {
          if (nextStatus === "Ready") {
            db.prepare("UPDATE tasks SET position = ? WHERE id = ?").run(appendPosition(db), id);
          }
          if (["Inbox", "Ready"].includes(nextStatus)) {
            delete task.slackThreadKey;
            task.sessionId = null;
            task.owner = null;
          }
          record(task, { action: "status", from: task.status, status: nextStatus });
          task.status = nextStatus;
        }
        Object.assign(task, changes);
        if (Object.keys(changes).length || Object.hasOwn(input, "position")) record(task, { action: "edit", fields: [...Object.keys(changes), ...(position === undefined ? [] : ["position"])] });
        saveTask(db, task);
        if (Object.hasOwn(input, "position")) {
          const rows = db.prepare("SELECT id, position, status FROM tasks ORDER BY position").all();
          const ready = rows.filter((entry) => entry.status === "Ready");
          if (!Number.isSafeInteger(position) || position < 1 || position > ready.length) throw new Error("Invalid Ready position.");
          const target = rows.indexOf(ready[position - 1]);
          const from = rows.findIndex((row) => row.id === id);
          const positions = rows.map((row) => row.position);
          rows.splice(target, 0, rows.splice(from, 1)[0]);
          const update = db.prepare("UPDATE tasks SET position = ? WHERE id = ?");
          for (let index = Math.min(from, target); index <= Math.max(from, target); index++) update.run(positions[index], rows[index].id);
        }
        return task;
      });
    },
    // The caller supplies a runtime-verified native session ID or explicit trusted manual owner.
    claim(id, attribution) {
      return run((db) => {
        let sessionId = null;
        let owner = null;
        if (typeof attribution === "object" && attribution !== null) {
          if (Object.keys(attribution).length !== 1 || !nonempty(attribution.owner)) throw new Error("A trusted owner is required for a manual claim.");
          owner = attribution.owner;
        } else {
          if (!nonempty(attribution)) throw new Error("A verified session ID is required to claim a task.");
          sessionId = attribution;
        }
        const row = id == null ? db.prepare("SELECT body FROM tasks WHERE status = 'Ready' ORDER BY position LIMIT 1").get() : null;
        const task = id == null ? (row && JSON.parse(row.body)) : findTask(db, id);
        if (!task) return null;
        if (task.status !== "Ready") throw new Error(`Task ${id} is not Ready.`);
        task.status = "Running";
        task.sessionId = sessionId;
        task.owner = owner;
        record(task, { action: "claim", from: "Ready", status: "Running", sessionId, owner });
        saveTask(db, task);
        return task;
      });
    },
    // Runtime-only association; a receipt cannot attach to a later claim of the same task.
    retainThread(taskId, sessionId, claimIndex, key) {
      return run((db) => {
        if (!Number.isSafeInteger(taskId) || taskId < 1) return null;
        const row = db.prepare("SELECT body FROM tasks WHERE id = ?").get(taskId);
        const task = row && JSON.parse(row.body);
        if (!task || !nonempty(sessionId) || claimIndex < 0 || !/^slack:[CG][A-Z0-9]+:\d+\.\d+$/u.test(key)
          || task.sessionId !== sessionId || task.history.findLastIndex(event => event.action === "claim") !== claimIndex
          || task.slackThreadKey === key) return null;
        task.slackThreadKey = key;
        saveTask(db, task);
        return task;
      });
    },
    comment(id, input) {
      return run((db) => {
        checkFields(input, ["text", "author"]);
        if (!nonempty(input.text)) throw new Error("Comment text is required.");
        if (Object.hasOwn(input, "author") && !nonempty(input.author)) throw new Error("Invalid comment author.");
        const task = findTask(db, id);
        record(task, { action: "comment" });
        task.comments.push({ ...input, at: task.updatedAt });
        saveTask(db, task);
        return task;
      });
    },
  };
}
