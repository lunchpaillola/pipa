import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import path from "node:path";
import { startTaskView } from "./task-view.mjs";
import { shareTaskView } from "./task-share.mjs";
import { pipaPaths, readInstanceLock, verifyInstanceOwner, writePrivateJson } from "./state.mjs";

const maxBytes = 1024 * 1024;
const endpointFile = (paths) => path.join(paths.directory, "dispatch.json");

export async function readDispatchFile(file) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of createReadStream(file, { end: maxBytes })) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("The dispatch file exceeds 1 MiB.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The local profile owner can already run routines and OpenCode. No Slack
// identity or credentials cross this endpoint.
export async function startDispatchEndpoint(dispatch, generation, paths = pipaPaths(), task, taskView, { createShareClient } = {}) {
  let view;
  const shares = new Map();
  let stopping = false;
  const token = randomUUID();
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || (request.url !== "/" && !(request.url === "/tasks" && task) && !(request.url === "/task-view" && task && taskView) && !(request.url === "/task-share" && taskView)) || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(404).end();
      return;
    }
    if (request.url === "/task-share") {
      request.resume();
      if (stopping) return response.writeHead(503).end();
      const lease = new AbortController();
      const disconnect = () => lease.abort();
      response.once("close", disconnect);
      const running = shareTaskView(taskView, url => {
        // This private owner-authenticated response is the only place the URL is returned.
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        response.write(`${url}\n`);
      }, { signal: lease.signal, createClient: createShareClient });
      shares.set(lease, running);
      try {
        await running;
        if (!response.destroyed) {
          if (!response.headersSent) response.writeHead(503);
          response.end();
        }
      } catch {
        if (!response.headersSent && !response.destroyed) response.writeHead(503).end();
        else response.destroy();
      } finally {
        shares.delete(lease);
        response.off("close", disconnect);
      }
      return;
    }
    if (request.url === "/task-view") {
      request.resume();
      if (stopping) return response.writeHead(503).end();
      try {
        view ??= startTaskView(task, taskView);
        const { url } = await view;
        return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url }));
      } catch { view = undefined; return response.writeHead(503).end(); }
    }
    const taskRoute = request.url === "/tasks";
    let tasks;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (!taskRoute && bytes > maxBytes) {
          response.writeHead(413, { connection: "close" }).end();
          return;
        }
        chunks.push(chunk);
      }
      tasks = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (taskRoute ? !validTaskRequest(tasks) : !Array.isArray(tasks) || !tasks.length) throw new Error();
    } catch {
      response.writeHead(400).end();
      return;
    }
    try {
      const outcomes = taskRoute
        ? await task({ action: tasks.action, ...(Object.hasOwn(tasks, "id") ? { id: tasks.id } : {}), ...(tasks.input ? { input: tasks.input } : {}) },
          { actor: "owner", ...(tasks.runRef ? { runRef: tasks.runRef } : {}) })
        : await dispatch(tasks);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(outcomes));
    } catch (error) {
      if (taskRoute && /^(Invalid task (status|title|description|category|source|resultLinks)|Invalid Ready position|Invalid Done page|Use claim to move a task to Running|New task status must be Inbox or Ready|A task title is required|Comment text is required)\.$/u.test(error.message)) {
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message }));
      } else if (taskRoute && /^(Task \d+ (is not Ready|not found)|Only Ready tasks can be reordered|Unknown or stale task run reference)\.$/u.test(error.message)) {
        response.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message }));
      } else response.writeHead(503).end();
    }
  });
  const file = endpointFile(paths);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const stop = async () => {
    stopping = true;
    for (const lease of shares.keys()) lease.abort();
    const timeout = setTimeout(() => server.closeAllConnections(), 15_000);
    try {
      const shareStops = Promise.allSettled(shares.values());
      await Promise.all([new Promise((resolve) => server.close(resolve)), view?.then((started) => started.stop(), () => undefined), shareStops]);
      if ((await shareStops).some(result => result.status === "rejected")) throw new Error("Task sharing cleanup failed.");
    } finally {
      clearTimeout(timeout);
      await rm(file, { force: true });
    }
  };
  try {
    await writePrivateJson(file, { port: server.address().port, token, generation });
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}

export async function dispatchBatch(input, paths = pipaPaths()) {
  if (Buffer.byteLength(input) > maxBytes) throw new Error("The dispatch file exceeds 1 MiB.");
  return sendOwnerRequest(input, paths, "/");
}

export function requestTask(input, paths = pipaPaths()) {
  return sendOwnerRequest(JSON.stringify(input), paths, "/tasks");
}

export function requestTaskView(paths = pipaPaths()) {
  return sendOwnerRequest("", paths, "/task-view");
}

export function requestTaskShare(paths = pipaPaths(), signal) {
  return sendOwnerRequest("", paths, "/task-share", signal);
}

async function sendOwnerRequest(input, paths, route, signal) {
  let endpoint;
  try {
    endpoint = JSON.parse(await readFile(endpointFile(paths), "utf8"));
  } catch {
    throw new Error("No dispatch endpoint found. Start the local Pipa Socket profile first.");
  }
  const { port, token, generation } = endpoint ?? {};
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== "string" || !/^[0-9a-f-]{36}$/u.test(token)) {
    throw new Error("Invalid dispatch endpoint for this profile.");
  }
  const owner = await readInstanceLock(paths.lock);
  if (!generation || owner?.generation !== generation || !verifyInstanceOwner(owner)) {
    throw new Error("No active dispatch endpoint. Start the local Pipa Socket profile first.");
  }
  let response;
  let taskError;
  try {
    // A batch can take longer than fetch's implicit response-header deadline.
    response = await new Promise((resolve, reject) => {
      const pending = request({ host: "127.0.0.1", port, method: "POST", path: route, agent: false, signal,
        headers: { authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(input) },
      }, resolve);
      pending.once("error", reject);
      pending.end(input);
    });
    if (route === "/task-share" && response.statusCode === 200) return response;
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    if (response.statusCode === 200) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (route === "/tasks" && [400, 409].includes(response.statusCode) && chunks.length) taskError = JSON.parse(Buffer.concat(chunks).toString("utf8")).error;
  } catch {
    if (route === "/task-view") throw new Error("Could not connect to the local task view launcher.");
    if (route === "/task-share") throw new Error("Could not connect to the local task sharing service.");
    throw new Error(route === "/tasks" ? "Task connection failed; check whether the change was saved before retrying." : "Dispatch connection failed; check whether any tasks ran before retrying.");
  }
  if (route === "/task-view") throw new Error("The local Pipa Socket profile could not open the task view.");
  if (route === "/task-share") throw new Error("The local Pipa Socket profile could not start task sharing.");
  if (route === "/tasks") throw new Error(taskError ?? (response.statusCode === 400 ? "Invalid task request." : "The local Pipa Socket profile could not complete the task request."));
  if (response.statusCode === 400) throw new Error("Provide a non-empty JSON array of dispatch tasks.");
  throw new Error("The local Pipa Socket profile did not accept this batch.");
}

function validTaskRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some((key) => !["action", "id", "input", "runRef"].includes(key))) return false;
  if (Object.hasOwn(value, "runRef") && (typeof value.runRef !== "string" || !value.runRef)) return false;
  const validId = Number.isSafeInteger(value.id) && value.id > 0;
  const hasId = Object.hasOwn(value, "id");
  const hasInput = Object.hasOwn(value, "input");
  const fields = ["title", "description", "category", "source", "resultLinks"];
  const validInput = (keys) => value.input && typeof value.input === "object" && !Array.isArray(value.input)
    && Object.keys(value.input).every((key) => keys.includes(key));
  switch (value.action) {
    case "add": return !hasId && validInput([...fields, "status"]);
    case "list": return !hasId && !hasInput;
    case "listDone": return !hasId && validInput(["limit", "offset"]);
    case "show": return validId && !hasInput;
    case "edit": return validId && validInput([...fields, "status", "position"]);
    case "claim": return (validId || value.id === null) && !hasInput;
    case "comment": return validId && validInput(["text"]);
    default: return false;
  }
}
