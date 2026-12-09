import { readFile } from "node:fs/promises";
import path from "node:path";
import { pipaPaths, writePrivateJson } from "./state.mjs";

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

async function loadTasks(file) {
  try {
    const state = JSON.parse(await readFile(file, "utf8"));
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

function findTask(state, id) {
  const task = state.tasks.find((entry) => entry.id === id);
  if (!task) throw new Error(`Task ${id} not found.`);
  return task;
}

function record(task, event) {
  task.updatedAt = new Date().toISOString();
  task.history.push({ ...event, at: task.updatedAt });
}

// Instantiate once in the running profile; its instance lock is the cross-process writer boundary.
export function createTaskStore(file = path.join(pipaPaths().directory, "tasks.json"), writeJson = writePrivateJson) {
  let tail = Promise.resolve();
  function run(operation, mutate = false) {
    const result = tail.then(async () => {
      const state = await loadTasks(file);
      const value = operation(state);
      if (mutate && value !== null) await writeJson(file, state);
      return value;
    });
    tail = result.catch(() => undefined);
    return result;
  }
  return {
    add(input) {
      return run((state) => {
        checkFields(input, [...fields, "status"]);
        if (Object.hasOwn(input, "status") && !["Inbox", "Ready"].includes(input.status)) throw new Error("New task status must be Inbox or Ready.");
        if (!nonempty(input.title)) throw new Error("A task title is required.");
        if (!Number.isSafeInteger(state.nextId + 1)) throw new Error("Task ID range exhausted.");
        const task = {
          id: state.nextId++, description: "", category: null, source: null, resultLinks: [], ...input,
          status: input.status ?? "Inbox", sessionId: null, owner: null, createdAt: new Date().toISOString(), comments: [], history: [],
        };
        record(task, { action: "add", status: task.status });
        state.tasks.push(task);
        return task;
      }, true);
    },
    list() {
      return run((state) => [...state.tasks.filter((task) => task.status === "Ready"), ...state.tasks.filter((task) => task.status !== "Ready")]);
    },
    show(id) {
      return run((state) => findTask(state, id));
    },
    edit(id, input) {
      return run((state) => {
        checkFields(input, [...fields, "status", "position"]);
        const task = findTask(state, id);
        const { status, position, ...changes } = input;
        if (Object.hasOwn(input, "status")) {
          if (!statuses.includes(status)) throw new Error("Invalid task status.");
          if (status === "Running") throw new Error("Use claim to move a task to Running.");
        }
        const nextStatus = status ?? task.status;
        if (Object.hasOwn(input, "position") && nextStatus !== "Ready") throw new Error("Only Ready tasks can be reordered.");
        if (nextStatus !== task.status) {
          if (nextStatus === "Ready") {
            state.tasks.splice(state.tasks.indexOf(task), 1);
            state.tasks.push(task);
          }
          if (["Inbox", "Ready"].includes(nextStatus)) {
            delete task.slackThreadKey;
            task.sessionId = null;
            task.owner = null;
          }
          record(task, { action: "status", from: task.status, status: nextStatus });
          task.status = nextStatus;
        }
        if (Object.hasOwn(input, "position")) {
          const ready = state.tasks.filter((entry) => entry.status === "Ready");
          if (!Number.isSafeInteger(position) || position < 1 || position > ready.length) throw new Error("Invalid Ready position.");
          const target = state.tasks.indexOf(ready[position - 1]);
          state.tasks.splice(state.tasks.indexOf(task), 1);
          state.tasks.splice(target, 0, task);
        }
        Object.assign(task, changes);
        if (Object.keys(changes).length || Object.hasOwn(input, "position")) record(task, { action: "edit", fields: [...Object.keys(changes), ...(position === undefined ? [] : ["position"])] });
        return task;
      }, true);
    },
    // The caller supplies a runtime-verified native session ID or explicit trusted manual owner.
    claim(id, attribution) {
      return run((state) => {
        let sessionId = null;
        let owner = null;
        if (typeof attribution === "object" && attribution !== null) {
          if (Object.keys(attribution).length !== 1 || !nonempty(attribution.owner)) throw new Error("A trusted owner is required for a manual claim.");
          owner = attribution.owner;
        } else {
          if (!nonempty(attribution)) throw new Error("A verified session ID is required to claim a task.");
          sessionId = attribution;
        }
        const task = id == null ? state.tasks.find((entry) => entry.status === "Ready") : findTask(state, id);
        if (!task) return null;
        if (task.status !== "Ready") throw new Error(`Task ${id} is not Ready.`);
        task.status = "Running";
        task.sessionId = sessionId;
        task.owner = owner;
        record(task, { action: "claim", from: "Ready", status: "Running", sessionId, owner });
        return task;
      }, true);
    },
    // Runtime-only association; a receipt cannot attach to a later claim of the same task.
    retainThread(taskId, sessionId, claimIndex, key) {
      return run((state) => {
        const task = state.tasks.find(entry => entry.id === taskId);
        if (!task || !nonempty(sessionId) || claimIndex < 0 || !/^slack:[CG][A-Z0-9]+:\d+\.\d+$/u.test(key)
          || task.sessionId !== sessionId || task.history.findLastIndex(event => event.action === "claim") !== claimIndex
          || task.slackThreadKey === key) return null;
        task.slackThreadKey = key;
        return task;
      }, true);
    },
    comment(id, input) {
      return run((state) => {
        checkFields(input, ["text", "author"]);
        if (!nonempty(input.text)) throw new Error("Comment text is required.");
        if (Object.hasOwn(input, "author") && !nonempty(input.author)) throw new Error("Invalid comment author.");
        const task = findTask(state, id);
        record(task, { action: "comment" });
        task.comments.push({ ...input, at: task.updatedAt });
        return task;
      }, true);
    },
  };
}
