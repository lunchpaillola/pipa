import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { taskCli } from "../src/task-cli.mjs";
import { shareTaskView } from "../src/task-share.mjs";
import { requestTaskShare, requestTaskView, startDispatchEndpoint } from "../src/dispatch.mjs";
import { acquireInstanceLock, pipaPaths } from "../src/state.mjs";

function fakeTransport({ startupError, waitForAbort, closeError, disposeError, hangClose, hangDispose, gate } = {}) {
  const closed = Promise.withResolvers();
  const started = Promise.withResolvers();
  const disposed = Promise.withResolvers();
  let target, url, options, closeCount = 0, disposeCount = 0, creates = 0;
  const createClient = async () => {
    creates++;
    return {
      tunnel: { async connect(input) {
        options = input;
        const [name, address] = Object.entries(input.routes)[0];
        target = `http://${address}`;
        url = `https://${name}.synthetic.opentunnel.xyz/`;
        started.resolve();
        if (startupError) throw new Error("private-startup-error");
        if (waitForAbort) await new Promise((resolve, reject) => input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true }));
        if (gate) await gate.promise;
        return { urls: { [name]: url }, closed: closed.promise, async close() {
          closeCount++;
          if (hangClose) return new Promise(() => {});
          closed.resolve();
          if (closeError) throw new Error("private-close-error");
        } };
      } },
      async dispose() {
        disposeCount++;
        disposed.resolve();
        if (hangDispose) return new Promise(() => {});
        if (disposeError) throw new Error("private-dispose-error");
      },
    };
  };
  return { createClient, started: started.promise, disposed: disposed.promise, closed,
    get target() { return target; }, get url() { return url; }, get options() { return options; },
    get counts() { return { creates, closeCount, disposeCount }; } };
}

function fixtureView() {
  const tasks = [{ id: 1, title: "Synthetic task", status: "Running", description: "Display description", history: [], comments: [], sessionId: "ses_fixture" }];
  const interaction = { taskId: 1, type: "permission", sessionId: "ses_fixture", request: { id: "per_fixture", permission: "read" } };
  let pending = true;
  const replies = [];
  return { tasks, replies, view: {
    async list() { return { tasks, interactions: pending ? [interaction] : [] }; },
    async reply(id, input) {
      if (!pending || id !== 1 || input.requestId !== "per_fixture") throw new Error("stale");
      replies.push({ id, input }); pending = false;
    },
  } };
}

async function ownerFixture(t, transport = fakeTransport()) {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-share-owner-"));
  const paths = pipaPaths(home);
  const release = await acquireInstanceLock(paths.lock);
  const fixture = fixtureView();
  const stop = await startDispatchEndpoint(() => assert.fail("Dispatch called"), release.identity.generation, paths,
    () => assert.fail("Task action called"), fixture.view, { createShareClient: transport.createClient });
  t.after(async () => { await stop(); await release(); await rm(home, { recursive: true, force: true }); });
  const endpoint = JSON.parse(await readFile(path.join(paths.directory, "dispatch.json"), "utf8"));
  return { ...fixture, transport, home, paths, endpoint, stop };
}

function send(target, url, route, { method = "GET", authorization, origin, host, body, chunked = false, contentLength } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(route, target), { method, agent: false, headers: {
      host: host ?? new URL(url).host, ...(authorization ? { authorization } : {}), ...(origin ? { origin } : {}),
      ...(body || contentLength ? { "content-type": "application/json" } : {}), ...(chunked ? { "transfer-encoding": "chunked" } : {}),
      ...(contentLength ? { "content-length": contentLength } : {}),
    } }, async res => {
      try { const chunks = []; for await (const chunk of res) chunks.push(chunk); resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers }); }
      catch (error) { reject(error); }
    });
    req.once("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
const credential = html => `Bearer ${html.match(/\}\)\("([0-9a-f]{64})"\);<\/script>/u)[1]}`;
const stripSession = html => html.replace(/<head><script>.*?<\/script>/u, "<head>");
const decision = { type: "permission", sessionId: "ses_fixture", requestId: "per_fixture", decision: { type: "reply", reply: "once" } };

test("sharing is opt-in; ordinary help and local open never initialize the SDK", async t => {
  let output = "";
  const io = { output: { write: text => { output += text; } } };
  await taskCli(["--help"], io);
  assert.match(output, /share --public/u);
  await assert.rejects(taskCli(["share"], io), /share --public/u);
  await assert.rejects(taskCli(["share", "--public", "--json"], io), /share --public/u);
  const f = await ownerFixture(t);
  assert.equal((await fetch(`http://127.0.0.1:${f.endpoint.port}/task-share`, { method: "POST" })).status, 404);
  const { url } = await requestTaskView(f.paths);
  assert.equal((await fetch(url)).status, 200);
  assert.equal(f.transport.counts.creates, 0);
});

test("the generated HTTPS URL alone enters the same task page and native actions, isolated from owner dispatch", async t => {
  const f = await ownerFixture(t);
  const { url: localUrl } = await requestTaskView(f.paths);
  const localOrigin = new URL(localUrl).origin;
  const localHtml = await (await fetch(localUrl)).text();
  const localAuth = credential(localHtml);
  const lease = new AbortController();
  t.after(() => lease.abort());
  const stream = await requestTaskShare(f.paths, lease.signal);
  stream.on("error", () => {});
  const [chunk] = await once(stream, "data");
  const url = String(chunk).trim();
  assert.equal(url, f.transport.url);
  assert.match(url, /^https:\/\/[a-f0-9]{32}\.synthetic\.opentunnel\.xyz\/$/u);
  assert.ok(!url.includes(f.endpoint.token));
  const target = f.transport.target;
  assert.notEqual(new URL(target).port, String(f.endpoint.port));
  assert.notEqual(new URL(target).port, new URL(localOrigin).port);
  assert.equal(Object.keys(f.transport.options.routes).length, 1);
  assert.equal(f.transport.options.onRouteConflict, "fail");
  const origin = new URL(url).origin;
  assert.equal((await send(target, url, "/", { host: "unexpected.invalid" })).status, 404);
  assert.equal((await send(target, url, "/api/tasks")).status, 404);
  const shared = await send(target, url, "/");
  assert.equal(shared.status, 200);
  assert.equal(shared.headers["cache-control"], "no-store");
  assert.equal(shared.headers["referrer-policy"], "no-referrer");
  assert.equal(stripSession(shared.body), stripSession(localHtml));
  assert.ok(!shared.body.includes(f.endpoint.token));
  const auth = credential(shared.body);
  assert.notEqual(auth, localAuth);
  assert.equal((await send(target, url, "/api/tasks", { authorization: localAuth })).status, 404);
  assert.equal((await fetch(`${localOrigin}/api/tasks`, { headers: { authorization: auth } })).status, 404);
  const read = await send(target, url, "/api/tasks", { authorization: auth });
  assert.deepEqual(JSON.parse(read.body), await f.view.list());
  f.tasks[0].title = "Changed";
  assert.equal(JSON.parse((await send(target, url, "/api/tasks", { authorization: auth })).body).tasks[0].title, "Changed");
  const action = "/api/tasks/1/interactions";
  assert.equal((await send(target, url, action, { method: "POST", authorization: auth, origin: "https://other.invalid", body: decision })).status, 403);
  assert.equal((await send(target, url, action, { method: "POST", origin, body: decision })).status, 404);
  const oversized = { ...decision, decision: { type: "answer", answer: { value: "x".repeat(1024 * 1024) } } };
  // The fixed-length request must be rejected from headers alone, before uploading its body.
  assert.equal((await send(target, url, action, { method: "POST", authorization: auth, origin,
    contentLength: Buffer.byteLength(JSON.stringify(oversized)) })).status, 413);
  assert.equal((await send(target, url, action, { method: "POST", authorization: auth, origin, chunked: true,
    body: oversized })).status, 413);
  assert.deepEqual(f.replies, []);
  assert.equal((await send(target, url, action, { method: "POST", authorization: auth, origin, body: decision })).status, 200);
  assert.equal((await send(target, url, action, { method: "POST", authorization: auth, origin, body: decision })).status, 409);
  assert.deepEqual(f.replies, [{ id: 1, input: decision }]);
  for (const [method, route] of [["POST", "/"], ["POST", "/tasks"], ["POST", "/api/tasks"], ["PATCH", "/api/tasks/1"], ["POST", "/api/tasks/1/comments"], ["GET", "/session"], ["POST", "/dispatch"], ["POST", "/task-share"]]) {
    assert.equal((await send(target, url, route, { method, authorization: auth, origin, body: method !== "GET" ? {} : undefined })).status, 404);
  }
  const second = await send(target, url, "/");
  assert.equal(credential(second.body), auth);
  lease.abort();
  await f.transport.disposed;
  await nextTurn();
  await assert.rejects(send(target, url, "/api/tasks", { authorization: auth }));
  assert.deepEqual(f.transport.counts, { creates: 1, closeCount: 1, disposeCount: 1 });
  assert.equal((await fetch(`${localOrigin}/api/tasks`, { headers: { authorization: localAuth } })).status, 200);
});

test("the shared listener is inaccessible until the SDK has supplied its expected origin", async () => {
  const gate = Promise.withResolvers();
  const transport = fakeTransport({ gate });
  const stop = new AbortController();
  const published = Promise.withResolvers();
  const running = shareTaskView(fixtureView().view, published.resolve, { signal: stop.signal, createClient: transport.createClient });
  try {
    await transport.started;
    assert.equal((await send(transport.target, transport.url, "/")).status, 404);
    gate.resolve();
    assert.equal(await published.promise, transport.url);
    assert.equal((await send(transport.target, transport.url, "/")).status, 200);
  } finally { gate.resolve(); stop.abort(); await running; }
});

test("startup failure, cancellation and unexpected closure clean up owned resources without leaking errors", async () => {
  for (const options of [{ startupError: true }, { waitForAbort: true }, {}, { closeError: true }]) {
    const f = fakeTransport(options);
    const stop = new AbortController();
    const printed = Promise.withResolvers();
    const running = shareTaskView(fixtureView().view, printed.resolve, { signal: stop.signal, createClient: f.createClient });
    const settled = options.waitForAbort ? running : assert.rejects(running, error => /sharing/i.test(error.message) && !/private-/u.test(error.message));
    await f.started;
    if (options.waitForAbort) stop.abort();
    else if (!options.startupError) {
      await printed.promise;
      if (options.closeError) stop.abort(); else f.closed.reject(new Error("private-tunnel-error"));
    }
    await settled;
    assert.deepEqual(f.counts, { creates: 1, closeCount: options.startupError || options.waitForAbort ? 0 : 1, disposeCount: 1 });
    await assert.rejects(send(f.target, f.url, "/"));
  }
});

test("owner shutdown closes active share leases and their listener", async t => {
  const f = await ownerFixture(t);
  const stream = await requestTaskShare(f.paths);
  stream.on("error", () => {});
  await once(stream, "data");
  await f.stop();
  assert.deepEqual(f.transport.counts, { creates: 1, closeCount: 1, disposeCount: 1 });
  await assert.rejects(send(f.transport.target, f.transport.url, "/"));
});

test("owner shutdown before publication fails the waiting share request", async t => {
  const transport = fakeTransport({ waitForAbort: true });
  const f = await ownerFixture(t, transport);
  const pending = requestTaskShare(f.paths);
  const failed = assert.rejects(pending, /could not start task sharing/u);
  await transport.started;
  await f.stop();
  await failed;
  assert.deepEqual(transport.counts, { creates: 1, closeCount: 0, disposeCount: 1 });
  await assert.rejects(send(transport.target, transport.url, "/"));
});

test("unconfirmed SDK teardown leaves the target reserved and revoked", async () => {
  const f = fakeTransport({ closeError: true, disposeError: true });
  const stop = new AbortController();
  const published = Promise.withResolvers();
  const running = shareTaskView(fixtureView().view, published.resolve, { signal: stop.signal, createClient: f.createClient });
  await published.promise;
  const auth = credential((await send(f.target, f.url, "/")).body);
  const failed = assert.rejects(running, /Task sharing cleanup failed/u);
  stop.abort();
  await failed;
  assert.equal((await send(f.target, f.url, "/")).status, 404);
  assert.equal((await send(f.target, f.url, "/api/tasks", { authorization: auth })).status, 404);
});

test("non-settling SDK teardown cannot block owner shutdown and the listener stays revoked", { timeout: 15000 }, async t => {
  const transport = fakeTransport({ hangClose: true, hangDispose: true });
  const f = await ownerFixture(t, transport);
  const stream = await requestTaskShare(f.paths);
  stream.on("error", () => {});
  await once(stream, "data");
  const auth = credential((await send(transport.target, transport.url, "/")).body);
  const failed = assert.rejects(f.stop(), /Task sharing cleanup failed/u);
  assert.equal((await send(transport.target, transport.url, "/api/tasks", { authorization: auth })).status, 404);
  await failed;
  assert.deepEqual(transport.counts, { creates: 1, closeCount: 1, disposeCount: 1 });
  assert.equal((await send(transport.target, transport.url, "/")).status, 404);
});

test("foreground CLI receives only the HTTPS URL and SIGTERM revokes the leased share", { timeout: 10000 }, async t => {
  const f = await ownerFixture(t);
  const cli = new URL("../bin/pipa.mjs", import.meta.url);
  const child = spawn(process.execPath, [cli.pathname, "task", "share", "--public"], {
    env: { PATH: process.env.PATH, HOME: f.home, PIPA_HOME: f.home }, stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let stdout = "", stderr = "", signalled = false;
  const exited = once(child, "exit");
  child.stdout.on("data", chunk => {
    stdout += chunk;
    if (!signalled && stdout.includes("\n")) { signalled = true; child.kill("SIGTERM"); }
  });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [code, signal] = await exited;
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.equal(stdout.trim(), f.transport.url);
  assert.equal(stderr, "");
  await f.transport.disposed;
  await nextTurn();
  await assert.rejects(send(f.transport.target, f.transport.url, "/"));
});
