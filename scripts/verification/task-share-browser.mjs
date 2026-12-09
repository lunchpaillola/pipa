// Isolated task fixture and local TLS proxy model OpenTunnel's unchanged HTTP forwarding.
// No real OpenTunnel connection or daily profile is used.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { requestTaskShare, requestTaskView, startDispatchEndpoint } from "../../src/dispatch.mjs";
import { acquireInstanceLock, pipaPaths } from "../../src/state.mjs";

const chrome = process.env.CHROME_BIN || (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const home = await mkdtemp(path.join(os.tmpdir(), "pipa-share-browser-"));
const paths = pipaPaths(home);
const release = await acquireInstanceLock(paths.lock);
const lease = new AbortController();
const browsers = [];
const replies = [];
const tasks = [
  { id: 1, title: "Permission fixture", status: "Running", description: "Synthetic task description", history: [], comments: [], sessionId: "ses_fixture",
    slackThreadUrl: "https://example.invalid/thread", resultLinks: ["https://example.invalid/result"] },
  { id: 2, title: "Question fixture", status: "Running", history: [], comments: [], sessionId: "ses_question" },
  { id: 3, title: "Completed fixture", status: "Done", history: [{ action: "status", status: "Done", at: "2026-12-01T12:00:00Z" }], comments: [] },
  { id: 4, title: "Form fixture", status: "Running", history: [], comments: [], sessionId: "ses_form" },
];
let interactions = [
  { taskId: 1, type: "permission", sessionId: "ses_fixture", request: { id: "per_fixture", permission: "read" } },
  { taskId: 2, type: "question", sessionId: "ses_question", request: { id: "q_fixture", questions: [{ header: "Pick", question: "Which?", options: [{ label: "A" }, { label: "B" }], multiple: true, custom: false }] } },
  { taskId: 4, type: "form", sessionId: "ses_form", request: { id: "form_fixture", fields: [{ key: "note", type: "string", title: "Notes", required: true }] } },
];
const view = {
  async list() { return { tasks, interactions }; },
  async reply(id, input) {
    const item = interactions.find(i => i.taskId === id && i.request.id === input.requestId);
    if (!item) throw new Error("Stale request");
    replies.push({ id, input });
    interactions = interactions.filter(i => i !== item);
  },
};
let proxy, target, stop;
const closed = Promise.withResolvers();
const disposed = Promise.withResolvers();
try {
  const key = path.join(home, "fixture.key"), cert = path.join(home, "fixture.crt");
  await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=*.synthetic.opentunnel.xyz", "-keyout", key, "-out", cert]);
  const tls = { key: await readFile(key), cert: await readFile(cert) };
  stop = await startDispatchEndpoint(() => assert.fail("Dispatch called"), release.identity.generation, paths,
    () => assert.fail("Task edits called"), view, { createShareClient: async () => ({
      tunnel: { async connect({ routes }) {
        const [name, address] = Object.entries(routes)[0];
        target = `http://${address}`;
        proxy = createServer(tls, (incoming, outgoing) => {
          const forward = request(new URL(incoming.url, target), { method: incoming.method, headers: incoming.headers }, response => {
            outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing);
          });
          forward.on("error", () => outgoing.writeHead(502).end());
          incoming.pipe(forward);
        });
        await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
        const url = `https://${name}.synthetic.opentunnel.xyz:${proxy.address().port}/`;
        return { urls: { [name]: url }, closed: closed.promise, async close() {
          const done = new Promise(resolve => proxy.close(resolve));
          proxy.closeAllConnections();
          await done;
          closed.resolve();
        } };
      } }, async dispose() { disposed.resolve(); },
    }) });
  const { url: localUrl } = await requestTaskView(paths);
  const stream = await requestTaskShare(paths, lease.signal);
  stream.on("error", () => {});
  const [chunk] = await once(stream, "data");
  const sharedUrl = String(chunk).trim();
  assert.equal(new URL(sharedUrl).pathname, "/");
  assert.equal(new URL(sharedUrl).hash + new URL(sharedUrl).search, "");
  const launch = async () => {
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-proxy-server",
      "--host-resolver-rules=MAP *.synthetic.opentunnel.xyz 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
    browsers.push(browser);
    return browser.newPage({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true });
  };
  const local = await launch();
  const shared = await launch();
  await Promise.all([local.goto(localUrl), shared.goto(sharedUrl)]);
  for (const page of [local, shared]) {
    await page.locator("#row-1").getByText("Permission fixture").waitFor();
    assert.equal(await page.locator("#row-1").getAttribute("data-slot"), "item");
    assert.equal(await page.locator("#row-1 [data-slot='item-title']").innerText(), "Permission fixture");
    assert.equal(await page.getByRole("link", { name: "See all done" }).getAttribute("data-slot"), "button");
    assert.equal(await page.locator("main").getByText(/read[ -]only|shared view/i).count(), 0);
    assert.equal(await page.evaluate(() => location.pathname), "/");
    assert.match(await page.evaluate(() => sessionStorage.getItem("pipa-task-session")), /^[0-9a-f]{64}$/u);
  }
  assert.equal(await shared.locator("main").innerHTML(), await local.locator("main").innerHTML());
  await Promise.all([local.locator("#row-1").click(), shared.locator("#row-1").click()]);
  for (const page of [local, shared]) {
    const allow = page.getByRole("button", { name: "Allow once" });
    await allow.waitFor();
    assert.equal(await allow.getAttribute("data-slot"), "button");
    for (const name of ["Back to tasks", "Open Slack thread", "https://example.invalid/result"]) {
      assert.equal(await page.getByRole("link", { name }).getAttribute("data-slot"), "button");
    }
  }
  assert.equal(await shared.locator("main").innerText(), await local.locator("main").innerText());
  await shared.getByRole("button", { name: "Allow once" }).click();
  await shared.getByRole("button", { name: "Allow once" }).waitFor({ state: "hidden" });
  await local.getByRole("button", { name: "Allow once" }).waitFor({ state: "hidden", timeout: 15000 });
  await shared.getByRole("link", { name: "Back to tasks" }).click();
  await shared.locator("#row-2").click();
  await shared.getByLabel("A", { exact: true }).check();
  await shared.getByRole("button", { name: "Submit answers" }).click();
  await shared.getByRole("button", { name: "Submit answers" }).waitFor({ state: "hidden" });
  await shared.getByRole("link", { name: "Back to tasks" }).click();
  await shared.locator("#row-4").click();
  await shared.getByLabel("Answer", { exact: true }).fill("Synthetic answer");
  await shared.getByRole("button", { name: "Submit form" }).click();
  await shared.getByRole("button", { name: "Submit form" }).waitFor({ state: "hidden" });
  assert.deepEqual(replies, [
    { id: 1, input: { type: "permission", sessionId: "ses_fixture", requestId: "per_fixture", decision: { type: "reply", reply: "once" } } },
    { id: 2, input: { type: "question", sessionId: "ses_question", requestId: "q_fixture", decision: { type: "answer", answers: [["A"]] } } },
    { id: 4, input: { type: "form", sessionId: "ses_form", requestId: "form_fixture", decision: { type: "answer", answer: { note: "Synthetic answer" } } } },
  ]);
  const fresh = await launch();
  await fresh.goto(sharedUrl);
  await fresh.locator("#row-1").getByText("Permission fixture").waitFor();
  assert.equal(await fresh.locator(".needs #row-1, .needs #row-2, .needs #row-4").count(), 0);
  await fresh.getByRole("link", { name: "See all done" }).click();
  await fresh.getByRole("heading", { name: "Completed tasks" }).waitFor();
  lease.abort();
  await disposed.promise;
  await assert.rejects(shared.reload());
  assert.equal((await local.reload()).status(), 200);
  console.log("PASS: identical local/shared task page and Item/Button components, URL-only fresh browser, exact native approval, question and form replies, refresh and owned teardown");
} finally {
  lease.abort();
  await Promise.all(browsers.map(browser => browser.close()));
  await stop?.();
  await release();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
