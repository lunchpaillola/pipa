import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import path from "node:path";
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
export async function startDispatchEndpoint(dispatch, generation, paths = pipaPaths()) {
  const token = randomUUID();
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/" || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(404).end();
      return;
    }
    let tasks;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          response.writeHead(413, { connection: "close" }).end();
          return;
        }
        chunks.push(chunk);
      }
      tasks = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!Array.isArray(tasks) || !tasks.length) throw new Error();
    } catch {
      response.writeHead(400).end();
      return;
    }
    try {
      const outcomes = await dispatch(tasks);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(outcomes));
    } catch {
      response.writeHead(503).end();
    }
  });
  const file = endpointFile(paths);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const stop = async () => {
    const timeout = setTimeout(() => server.closeAllConnections(), 15_000);
    try {
      await new Promise((resolve) => server.close(resolve));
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
  try {
    // A batch can take longer than fetch's implicit response-header deadline.
    response = await new Promise((resolve, reject) => {
      const pending = request({ host: "127.0.0.1", port, method: "POST", agent: false,
        headers: { authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(input) },
      }, resolve);
      pending.once("error", reject);
      pending.end(input);
    });
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    if (response.statusCode === 200) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Dispatch connection failed; check whether any tasks ran before retrying.");
  }
  if (response.statusCode === 400) throw new Error("Provide a non-empty JSON array of dispatch tasks.");
  throw new Error("The local Pipa Socket profile did not accept this batch.");
}
