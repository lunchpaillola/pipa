import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSlackAdapter } from "@chat-adapter/slack";
import { SocketModeClient } from "@slack/socket-mode";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Card, CardText, Chat } from "chat";
import { checkSlackAppToken, checkSlackToken, createConversationRunner, createPendingInteractions, createPipaSlackAdapter, initializePipa, postResult, slackDestinationId, startPipa as startPipaRuntime } from "../src/app.mjs";
import { PipaRestartingError, PipaStoppedError, startSocketOpenCodeServer } from "../src/opencode.mjs";
import { createRuntimeFixture } from "./helpers/runtime-fixture.mjs";
import { createRoutineScheduler, normalizeRoutine } from "../src/routines.mjs";
import { acquireInstanceLock, createManifest, createSessionStore, pipaPaths, writePrivateJson } from "../src/state.mjs";
import { dispatchBatch, readDispatchFile, startDispatchEndpoint } from "../src/dispatch.mjs";

const temporaryHomes = [];
test.after(async () => {
  await Promise.all(temporaryHomes.map(home => rm(home, { recursive: true, force: true })));
});
async function startPipa(options) {
  if (options.paths) return startPipaRuntime({ routinesEnabled: false, ...options });
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-app-test-"));
  temporaryHomes.push(home);
  return startPipaRuntime({ routinesEnabled: false, loadCurrentConfig: async () => options.config,
    ...options, paths: pipaPaths(home) });
}
const slackBotScopes = ["commands", "files:read", "app_mentions:read", "assistant:write", "channels:history", "channels:read", "chat:write", "groups:history", "groups:read", "reactions:write", "users:read", "files:write"];

function slackForm(t, fields, submit = async () => {}, context = {}, interaction = {}) {
  const controls = createPendingInteractions(["U1"]);
  t.after(() => controls.close());
  let card;
  const decisions = [];
  const uploads = [];
  const thread = { id: "slack:C1:1.0", post: async value => { uploads.push(value); }, adapter: { webClient: { chat: {
    postMessage: async value => { card = value; return { ts: "2.0" }; },
    update: async value => { card = value; }, delete: async () => {},
  } } } };
  const result = controls.onInteraction({ thread, ...context }, { type: "form", request: { id: "frm_test", title: "Setup", fields }, signal: new AbortController().signal,
    submit: async value => { decisions.push(value); await submit(value); }, ...interaction });
  const actions = () => card.blocks.flatMap(block => block.elements ?? []);
  const click = async (prefix, extra = {}) => {
    const action = actions().find(action => action.action_id?.startsWith(`pipa_${prefix}_`));
    assert.ok(action, `Missing ${prefix}: ${JSON.stringify(card)}`);
    await controls.onAction({ actionId: action.action_id, value: action.value, threadId: thread.id, user: { userId: "U1" }, ...extra });
  };
  const text = async value => {
    let modal;
    await click("custom", { openModal: async value => { modal = value; } });
    return controls.onCustomAnswer({ privateMetadata: modal.privateMetadata, relatedThread: thread, user: { userId: "U1" }, values: { answer: value } });
  };
  return { result, decisions, uploads, click, text, actions, controls, thread, card: () => card };
}

test("oversized native form details stay accessible without exceeding Slack limits", async t => {
  const url = `https://example.com/action?state=${"x".repeat(3100)}`;
  const title = "Long title ".repeat(20);
  const description = "Full instructions ".repeat(200);
  const f = slackForm(t, [{ key: "external", type: "external", title, description, url }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.uploads.length, 1);
  const details = f.uploads[0].files[0].data.toString();
  for (const value of [title, description, url]) assert.ok(details.includes(value));
  assert.ok(f.card().blocks.length <= 50);
  for (const block of f.card().blocks) {
    if (block.type === "header") assert.ok(block.text.text.length <= 150);
    if (block.type === "section") assert.ok(block.text.text.length <= 3000);
  }
  assert.ok(!f.actions().some(action => action.url?.length > 3000));
  await f.click("finished");
  assert.deepEqual((await f.result).answer, { external: true });
});

test("large native choice lists use an attached numbered fallback with all values reachable", async t => {
  const options = Array.from({ length: 2000 }, (_, index) => ({ label: `Choice ${index + 1} ${"x".repeat(60)}`, value: `native-${index}` }));
  const f = slackForm(t, [{ key: "many", type: "string", options, required: true }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.card().blocks.length <= 50);
  assert.equal(f.uploads.length, 1);
  assert.match(f.uploads[0].files[0].data.toString(), /2000\. Choice 2000/u);
  await f.text("2000");
  assert.deepEqual((await f.result).answer, { many: "native-1999" });
});

test("native string forms allow multiline answers in Slack", async t => {
  const f = slackForm(t, [{ key: "body", type: "string", required: true, default: "" }]);
  await new Promise(resolve => setImmediate(resolve));
  let modal;
  await f.click("custom", { openModal: async value => { modal = value; } });
  assert.equal(modal.children[0].multiline, true);
  await f.controls.onCustomAnswer({ privateMetadata: modal.privateMetadata, relatedThread: f.thread, user: { userId: "U1" }, values: { answer: "first\nsecond" } });
  assert.deepEqual((await f.result).answer, { body: "first\nsecond" });
});

test("dispatch form stays editable when authorization is revoked during native submission", async (t) => {
  let allowed = ["U1"];
  const f = slackForm(t, [{ key: "body", type: "string", required: true }], undefined, {
    reauthorizeSubmission: true, loadAllowedUserIds: async () => allowed,
  }, {
    async submit(value, authorize) {
      if (value.answer.body === "Old answer") allowed = ["U2"];
      if (!await authorize()) return false;
      f.decisions.push(value);
    },
  });
  await waitFor(f.card);
  const original = f.card();
  await f.text("Old answer");
  assert.equal(f.card(), original);
  assert.deepEqual(f.decisions, []);
  let modal;
  await f.click("custom", { user: { userId: "U2" }, openModal: async value => { modal = value; } });
  assert.ok(modal, "an authorized responder can still use the original card");
  await f.controls.onCustomAnswer({ privateMetadata: modal.privateMetadata, relatedThread: f.thread, user: { userId: "U2" }, values: { answer: "New answer" } });
  assert.deepEqual((await f.result).answer, { body: "New answer" });
});

test("failed form-detail uploads can be retried from the same Slack card", async t => {
  const f = slackForm(t, [{ key: "external", type: "external", url: `https://example.com/?state=${"x".repeat(3100)}` }]);
  const upload = f.thread.post;
  let attempts = 0;
  f.thread.post = async value => {
    if (++attempts === 1) throw new Error("upload unavailable");
    return upload(value);
  };
  await new Promise(resolve => setImmediate(resolve));
  assert.match(JSON.stringify(f.card()), /could not be attached/u);
  assert.deepEqual(f.decisions, []);
  await f.click("details");
  assert.equal(f.uploads.length, 1);
  assert.doesNotMatch(JSON.stringify(f.card()), /could not be attached/u);
  await f.click("finished");
  assert.deepEqual((await f.result).answer, { external: true });
  assert.equal(attempts, 2);
});

test("failed form-detail warnings clear when advancing to a question without details", async t => {
  const f = slackForm(t, [
    { key: "external", type: "external", url: `https://example.com/?state=${"x".repeat(3100)}` },
    { key: "name", type: "string", required: true },
  ]);
  f.thread.post = async () => { throw new Error("upload unavailable"); };
  await new Promise(resolve => setImmediate(resolve));
  assert.match(JSON.stringify(f.card()), /could not be attached/u);
  await f.click("finished");
  assert.doesNotMatch(JSON.stringify(f.card()), /could not be attached|Show full details/u);
  await f.text("Ada");
  assert.deepEqual((await f.result).answer, { external: true, name: "Ada" });
});

test("failed form-detail warnings clear when rejected submission returns to attached details", async t => {
  const url = `https://example.com/?state=${"x".repeat(3100)}`;
  const f = slackForm(t, [
    { key: "first", type: "external", url },
    { key: "second", type: "external", url },
  ], async decision => { if (decision.type === "answer") throw new Error("native rejected"); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.uploads.length, 1);
  f.thread.post = async () => { throw new Error("upload unavailable"); };
  await f.click("finished");
  assert.match(JSON.stringify(f.card()), /could not be attached/u);
  await f.click("finished");
  assert.match(JSON.stringify(f.card()), /retry/u);
  assert.doesNotMatch(JSON.stringify(f.card()), /could not be attached|Show full details/u);
  assert.equal(f.uploads.length, 1);
  await f.click("dismiss");
  assert.equal((await f.result).type, "stop");
});

test("revoked authorization during form-detail upload prevents posting the Slack card", async t => {
  let allowed = true;
  const f = slackForm(t, [{ key: "external", type: "external", url: `https://example.com/?state=${"x".repeat(3100)}` }], undefined,
    { authorize: async () => { if (!allowed) throw new Error("revoked"); } });
  const upload = f.thread.post;
  f.thread.post = async value => { await upload(value); allowed = false; };
  await assert.rejects(f.result, /revoked/u);
  assert.equal(f.card(), undefined);
  assert.deepEqual(f.decisions, []);
});

test("Slack native forms submit typed values, keep hidden defaults out of cards and honor conditions", async t => {
  const f = slackForm(t, [
    { key: "secret", type: "string", hidden: true, default: "not-posted" },
    { key: "number", type: "number", required: true },
    { key: "integer", type: "integer", required: true },
    { key: "enabled", type: "boolean", required: true },
    { key: "inactive", type: "string", when: [{ key: "enabled", op: "eq", value: true }] },
    { key: "empty", type: "string", required: false, when: [{ key: "secret", op: "eq", value: "not-posted" }] },
    { key: "hiddenRequired", type: "string", hidden: true, required: true },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(JSON.stringify(f.card()), /not-posted/u);
  assert.ok((await f.text("Infinity"))?.errors);
  await f.text("0");
  assert.ok((await f.text("1.5"))?.errors);
  await f.text("2");
  const select = f.actions().find(action => action.type === "radio_buttons");
  assert.ok(select);
  await f.click("select", { value: select.options[1].value });
  await f.click("submit");
  await f.text("");
  await f.text("editable");
  const decision = await f.result;
  assert.deepEqual(decision.answer, { secret: "not-posted", number: 0, integer: 2, enabled: false, empty: "", hiddenRequired: "editable" });
  assert.doesNotMatch(JSON.stringify(f.card()), /not-posted/u);
});

test("Slack external forms require explicit acknowledgment and rejection remains editable", async t => {
  let attempts = 0;
  const f = slackForm(t, [{ key: "connect", type: "external", url: "https://example.com/connect" }], async () => {
    if (++attempts === 1) throw new Error("native rejected");
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.decisions.length, 0);
  assert.match(JSON.stringify(f.card()), /https:\/\/example.com\/connect/u);
  await f.click("external");
  assert.equal(f.decisions.length, 0, "opening the URL must not acknowledge completion");
  await f.click("finished");
  assert.equal(f.decisions.length, 1);
  assert.match(JSON.stringify(f.card()), /retry/u);
  await f.click("finished");
  assert.deepEqual((await f.result).answer, { connect: true });
});

test("Slack unknown and malformed forms remain visible and cancellable", async t => {
  for (const field of [{ key: "x", type: "future" }, { key: "x", type: "external", url: "javascript:alert(1)" }, null]) {
    const f = slackForm(t, [field]);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(JSON.stringify(f.card()), /cannot|unsupported|Unsupported/u);
    await f.click("dismiss");
    assert.equal((await f.result).type, "stop");
  }
});

test("Slack forms validate later fields before offering the first answer", async t => {
  for (const field of [null, { key: "later", type: "future" }, { key: "first", type: "string" },
    { key: "later", type: "string", options: [null] }, { key: "later", type: "multiselect" },
    { key: "later", type: "external", url: "javascript:alert(1)" },
    { key: "later", type: "external", url: "not a URL" },
    { key: "later", type: "string", when: [{ key: "later", op: "eq", value: "x" }] }]) {
    const f = slackForm(t, [{ key: "first", type: "string", required: true }, field]);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(JSON.stringify(f.card()), /unsupported or malformed/u);
    assert.ok(f.actions().every(action => action.action_id?.startsWith("pipa_dismiss_")));
    assert.deepEqual(f.decisions, []);
    await f.click("dismiss");
    assert.equal((await f.result).type, "stop");
  }
});

test("Slack forms preserve overflow choice values with an editable numbered fallback", async t => {
  const options = Array.from({ length: 105 }, (_, index) => ({ label: `Choice ${index + 1}`, value: `actual-${index}` }));
  const f = slackForm(t, [{ key: "many", type: "multiselect", required: true, options }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(JSON.stringify(f.card()), /Choice 105/u);
  await f.text("1, 105");
  assert.deepEqual((await f.result).answer, { many: ["actual-0", "actual-104"] });
});

test("Slack forms distinguish defaults from optional omission and explicit empty selections", async t => {
  const f = slackForm(t, [
    { key: "defaultFalse", type: "boolean", required: true, hidden: true, default: false },
    { key: "defaultZero", type: "integer", required: true, hidden: true, default: 0 },
    { key: "defaultEmpty", type: "string", hidden: true, default: "" },
    { key: "omitted", type: "string", required: false },
    { key: "unansweredEq", type: "string", required: true, when: [{ key: "omitted", op: "eq", value: "x" }] },
    { key: "unansweredNeq", type: "string", required: true, when: [{ key: "omitted", op: "neq", value: "x" }] },
    { key: "choices", type: "multiselect", options: [{ label: "A", value: "a" }] },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  await f.click("skip");
  const selector = f.actions().find(action => action.type === "checkboxes");
  const block = f.card().blocks.find(block => block.elements?.includes(selector));
  await f.click("submit", { raw: { state: { values: { [block.block_id]: { [selector.action_id]: { selected_options: [] } } } } } });
  assert.deepEqual((await f.result).answer, { defaultFalse: false, defaultZero: 0, defaultEmpty: "", choices: [] });
});

test("Slack form conditions AND earlier multiselect membership and inactive fields cannot be answered", async t => {
  const f = slackForm(t, [
    { key: "choices", type: "multiselect", hidden: true, default: ["a"], options: [{ label: "A", value: "a" }] },
    { key: "active", type: "string", required: true, when: [{ key: "choices", op: "eq", value: "a" }, { key: "choices", op: "neq", value: "b" }] },
    { key: "inactive", type: "string", required: true, default: "must-not-submit", when: [{ key: "choices", op: "eq", value: "b" }] },
    { key: "cascade", type: "string", required: true, when: [{ key: "inactive", op: "neq", value: "x" }] },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  await f.text("answer");
  assert.deepEqual((await f.result).answer, { choices: ["a"], active: "answer" });
});

test("Slack forms explicitly submit hidden defaults or use a visible field's default", async t => {
  const defaults = slackForm(t, [{ key: "enabled", type: "boolean", required: true, hidden: true, default: false }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(defaults.decisions, [], "even an all-hidden form needs explicit submission");
  await defaults.click("submit");
  assert.deepEqual((await defaults.result).answer, { enabled: false });
  const visible = slackForm(t, [{ key: "count", type: "integer", required: true, default: 0 }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(visible.actions().some(action => action.text?.text === "Use default"));
  await visible.click("skip");
  assert.deepEqual((await visible.result).answer, { count: 0 });
});

test("Slack forms use native selects for 11–100 choices and numbered fallback for long labels", async t => {
  for (const count of [11, 100]) for (const type of ["string", "multiselect"]) {
    const options = Array.from({ length: count }, (_, index) => ({ label: `Choice ${index}`, value: `native-${index}` }));
    const f = slackForm(t, [{ key: "pick", type, required: true, options }]);
    await new Promise(resolve => setImmediate(resolve));
    const selector = f.actions().find(action => action.type === (type === "string" ? "static_select" : "multi_static_select"));
    assert.equal(selector.options.length, count);
    const block = f.card().blocks.find(block => block.elements?.includes(selector));
    await f.click("submit", { raw: { state: { values: { [block.block_id]: { [selector.action_id]: type === "string" ? { selected_option: selector.options.at(-1) } : { selected_options: [selector.options.at(-1)] } } } } } });
    assert.deepEqual((await f.result).answer, { pick: type === "string" ? `native-${count - 1}` : [`native-${count - 1}`] });
  }
  for (const input of ["1", "text:1"]) {
    const f = slackForm(t, [{ key: "pick", type: "string", custom: true, options: [{ label: "Long label ".repeat(10), value: "opaque" }] }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(JSON.stringify(f.card()), /Long label/u);
    await f.text(input);
    assert.deepEqual((await f.result).answer, { pick: input === "1" ? "opaque" : "1" });
  }
});

test("legacy question overflow preserves opaque values and displayed labels", async t => {
  const options = Array.from({ length: 105 }, (_, index) => ({ label: `Choice ${index + 1}`, value: `actual-${index}` }));
  const f = slackForm(t, [], undefined, {}, { type: "question", request: { id: "q", questions: [{ header: "Choose", multiple: true, custom: false, required: true, options }] } });
  await new Promise(resolve => setImmediate(resolve));
  await f.text("1, 105");
  assert.deepEqual((await f.result).answers, [["actual-0", "actual-104"]]);
  assert.match(JSON.stringify(f.card()), /Choice 105/u);
  assert.doesNotMatch(JSON.stringify(f.card()), /actual-104/u);
});

test("legacy numbered answers preserve label-only option identity", async t => {
  const options = [{ label: "A".repeat(76) }, { label: "B" }];
  const f = slackForm(t, [], undefined, {}, { type: "question", request: { questions: [{ header: "Choose", multiple: true, custom: false, required: true, options }] } });
  await new Promise(resolve => setImmediate(resolve));
  await f.text("2, 1");
  assert.deepEqual((await f.result).answers, [["B", "A".repeat(76)]]);
});

test("oversized native form titles remain valid when submitted or dismissed", async t => {
  for (const dismiss of [false, true]) {
    const fields = [{ key: "value", type: "integer", required: true }];
    const f = slackForm(t, fields, undefined, {}, { request: { id: "frm_long", title: "Form title ".repeat(20), fields } });
    await new Promise(resolve => setImmediate(resolve));
    if (dismiss) await f.click("dismiss");
    else await f.text("1");
    await f.result;
    for (const block of f.card().blocks) if (block.type === "header") assert.ok(block.text.text.length <= 150);
  }
});

test("Slack form callbacks retain responder, thread, revocation and external-settlement checks", async t => {
  let allowed = ["U1"];
  const settled = Promise.withResolvers();
  const f = slackForm(t, [{ key: "n", type: "integer", required: true }], undefined, { loadAllowedUserIds: async () => allowed }, { settled: settled.promise });
  await new Promise(resolve => setImmediate(resolve));
  await f.click("dismiss", { user: { userId: "U2" } });
  await f.click("dismiss", { threadId: "slack:C2:1.0" });
  let modal;
  await f.click("custom", { openModal: async value => { modal = value; } });
  allowed = ["U2"];
  await f.controls.onCustomAnswer({ privateMetadata: modal.privateMetadata, relatedThread: f.thread, user: { userId: "U1" }, values: { answer: "0" } });
  await f.click("dismiss");
  assert.deepEqual(f.decisions, []);
  settled.resolve();
  assert.equal((await f.result).type, "cancelled");
  await f.click("dismiss", { user: { userId: "U2" } });
  assert.deepEqual(f.decisions, []);
});
for (const sessionId of [null, "ses_existing"]) test(`Slack requests preserve thread identity without reading history (${sessionId ?? "fresh session"})`, async (t) => {
  const calls = [];
  const reads = [];
  const posts = [];
  const handlers = {};
  const config = { botName: "Pipa", workingDirectory: "/work", slackBotToken: "xoxb-test", slackAppToken: "xapp-test", mentionOnly: true };
  const app = await startPipa({ config, checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => sessionId, set: async () => undefined },
    slackFetch: async (url, options) => {
      reads.push({ url: new URL(url), options });
      return Response.json({ ok: true, messages: [{ ts: "1.000001", text: "must not inject" }] });
    },
    executor: { runTurn: async (input) => { calls.push(input); return { text: "done", sessionId: "ses_existing" }; }, stopAll() {} },
    chat: { onNewMention: (fn) => { handlers.mention = fn; }, onSubscribedMessage: (fn) => { handlers.reply = fn; }, initialize: async () => undefined, shutdown: async () => undefined } });
  t.after(() => app.shutdown());
  const thread = { id: "slack:C1:1.000001", channel: { isDM: false }, subscribe: async () => undefined,
    adapter: { addReaction: async () => undefined, removeReaction: async () => undefined }, post: async (payload) => posts.push(payload) };
  const attachment = { name: "current.txt", size: 7, fetchData: () => assert.fail("The executor owns current downloads") };
  handlers.reply(thread, { id: "2.000001", text: "Ship Friday", author: { userId: "U3" }, raw: { thread_ts: "1.000001", ts: "2.000001" } });
  handlers.mention(thread, { id: "4.000001", text: "<@U1> summarize current", links: [{ url: "https://example.com/current" }], attachments: [attachment], author: { userId: "U1" }, raw: { thread_ts: "1.000001", ts: "4.000001" } });
  await waitFor(() => posts.length > 0);
  assert.equal(reads.length, 0);
  assert.equal(calls.length, 1);
  const input = calls[0];
  assert.equal(input.prompt, "summarize current\n\nFull links:\nhttps://example.com/current");
  assert.deepEqual(input.contextEnvironment, {
    PIPA_MESSAGE_CHANNEL: "slack", PIPA_CURRENT_SLACK_CHANNEL_ID: "C1",
    PIPA_CURRENT_SLACK_THREAD_TS: "1.000001", PIPA_CURRENT_SLACK_MESSAGE_TS: "4.000001", PIPA_REQUESTER_SLACK_USER_ID: "U1",
  });
  assert.deepEqual(input.attachments, [attachment]);
  assert.equal(input.sessionId, sessionId);
  assert.equal(Object.hasOwn(input, "prepareTurn"), false);
  assert.deepEqual(posts, [{ markdown: "done" }]);
  handlers.mention(thread, { id: "5.000001", text: "follow up", author: { userId: "U1" }, raw: { thread_ts: "1.000001", ts: "5.000001" } });
  await waitFor(() => posts.length === 2);
  assert.equal(reads.length, 0);
  assert.equal(calls[1].prompt, "follow up");
  assert.equal(calls[1].contextEnvironment.PIPA_CURRENT_SLACK_THREAD_TS, "1.000001");
  assert.equal(calls[1].contextEnvironment.PIPA_CURRENT_SLACK_MESSAGE_TS, "5.000001");
});

async function threadContextApp(t, options = {}) {
  const handlers = {};
  const calls = [];
  const reads = [];
  const posts = [];
  const finished = [];
  const config = { botName: "Pipa", workingDirectory: "/work", slackBotToken: "xoxb-test", slackAppToken: "xapp-test", ...options.config };
  const thread = { id: "slack:C1:1.000001", channel: { isDM: false }, subscribe: async () => undefined,
    adapter: { addReaction: async () => undefined, removeReaction: async (_thread, id) => finished.push(id) },
    post: async (payload) => { posts.push(payload); return options.post?.(payload); } };
  const app = await startPipa({ config, checkSlackToken: async () => ({ ok: true }),
    loadCurrentConfig: options.loadCurrentConfig ?? (async () => config),
    sessionStore: options.sessionStore ?? { keys: () => [], get: () => "ses_existing", set: async () => undefined },
    slackFetch: async (url, input) => {
      reads.push({ url: new URL(url), input });
      return options.slackFetch ? options.slackFetch(url, input) : Response.json({ ok: true, messages: [] });
    },
    executor: { capabilities: { backgroundResponses: options.background === true },
      abortTurn: options.abortTurn,
      runTurn: async (input) => { calls.push(input); return options.runTurn ? options.runTurn(input) : { text: "done", sessionId: "ses_existing" }; }, stopAll() {} },
    chat: { onNewMention: (fn) => { handlers.mention = fn; }, onSubscribedMessage: (fn) => { handlers.reply = fn; }, initialize: async () => undefined, shutdown: async () => undefined } });
  t.after(() => app.shutdown());
  const send = (id = "4.000001", overrides = {}, destination = thread) => handlers.mention(destination,
    { id, text: "<@U1> current request", author: { userId: "U1" }, raw: { thread_ts: "1.000001", ts: id }, ...overrides });
  return { app, config, thread, calls, reads, posts, finished, send, reply: handlers.reply };
}

test("folder recovery posts a short best-effort heads-up without exposing paths", async (t) => {
  let continued = false;
  const fixture = await threadContextApp(t, { runTurn: async (input) => {
    await input.beforeLocationRetry({ previousDirectory: "/private/missing-project", directory: "/private/start" }, input.signal);
    continued = true;
    return { text: "done", sessionId: "ses_existing" };
  } });
  fixture.send();
  await waitFor(() => fixture.finished.length === 1);
  assert.equal(continued, true);
  assert.equal(fixture.posts[0], "The old working folder is no longer available.");
  assert.doesNotMatch(JSON.stringify(fixture.posts), /\/private\//u);
  assert.deepEqual(fixture.posts.at(-1), { markdown: "done" });
});

for (const failure of ["post failed", "never settles"]) test(`folder recovery continues when its heads-up ${failure}`, async (t) => {
  let continued = false;
  const fixture = await threadContextApp(t, { post: async (payload) => {
    if (payload !== "The old working folder is no longer available.") return;
    if (failure === "post failed") throw new Error("Notice failed");
    return new Promise(() => {});
  }, runTurn: async (input) => {
    await input.beforeLocationRetry({ previousDirectory: "/old", directory: "/start" }, input.signal);
    continued = true;
    return { text: "done", sessionId: "ses_existing" };
  } });
  fixture.send();
  await waitFor(() => fixture.finished.length === 1);
  assert.equal(continued, true);
  assert.equal(fixture.posts.filter(payload => payload === "The old working folder is no longer available.").length, 1);
  assert.deepEqual(fixture.posts.at(-1), { markdown: "done" });
});

for (const failure of ["authorization revoked", "stopped"]) test(`folder recovery still checks Slack access when ${failure}`, async (t) => {
  let continued = false;
  const fixture = await threadContextApp(t, { runTurn: async input => {
    if (failure === "authorization revoked") fixture.config.allowedSlackUserIds = ["U2"];
    else fixture.app.stop();
    await input.beforeLocationRetry({ previousDirectory: "/old", directory: "/start" }, input.signal);
    continued = true;
    return { text: "must not deliver", sessionId: "ses_existing" };
  } });
  fixture.send();
  await waitFor(() => fixture.finished.length === 1);
  assert.equal(continued, false);
  assert.equal(fixture.posts.some(payload => payload?.markdown === "must not deliver"), false);
});

test("shutdown cancels pending folder-retry authorization without posting a late notice", async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let recovering = false;
  const fixture = await threadContextApp(t, { loadCurrentConfig: async () => {
    if (recovering) { entered.resolve(); await release.promise; }
    return {};
  }, runTurn: async input => {
    recovering = true;
    await input.beforeLocationRetry({ previousDirectory: "/old", directory: "/start" }, input.signal);
    return { text: "must not deliver", sessionId: "ses_existing" };
  } });
  fixture.send();
  await entered.promise;
  let timeout;
  try {
    await Promise.race([fixture.app.shutdown(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Shutdown waited for recovery authorization")), 500);
    })]);
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.posts, []);
    assert.equal(fixture.finished.length, 1);
  } finally { clearTimeout(timeout); release.resolve(); }
});

test("Slack thread context skips top-level events even when Chat assigns a thread ID", async (t) => {
  const fixture = await threadContextApp(t, { slackFetch: () => assert.fail("Top-level events must not read history") });
  const attachment = { name: "current.txt", size: 0 };
  let count = 0;
  for (const raw of [{ ts: "4.000001" }, { ts: "4.000001", thread_ts: "4.000001" }, {}]) {
    fixture.send("4.000001", { raw, attachments: [attachment], links: [{ url: "https://example.com/current" }] });
    count++;
    await waitFor(() => fixture.finished.length === count);
  }
  assert.equal(fixture.reads.length, 0);
  assert.equal(fixture.calls.length, 3);
  for (const input of fixture.calls) {
    assert.equal(input.prompt, "current request\n\nFull links:\nhttps://example.com/current");
    assert.deepEqual(input.attachments, [attachment]);
  }
});

test("Slack requests load the saved default model after pending authorization", async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let current = { defaultModel: { providerID: "provider", modelID: "old" } };
  const fixture = await threadContextApp(t, { loadCurrentConfig: async () => { entered.resolve(); await release.promise; return current; },
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined } });
  fixture.send();
  await entered.promise;
  current = { defaultModel: { providerID: "provider", modelID: "fresh" } };
  release.resolve();
  await waitFor(() => fixture.finished.length === 1);
  assert.deepEqual(fixture.calls[0].defaultModel, current.defaultModel);
  assert.equal(fixture.calls[0].sessionId, null, "A newly created session must receive the fresh fallback");
});

test("Slack thread failure delivery respects a newly enabled mention-only gate", async (t) => {
  const fixture = await threadContextApp(t, { loadCurrentConfig: async () => {
    return { ...fixture.config, mentionOnly: true };
  } });
  fixture.reply(fixture.thread, { id: "4.000001", text: "current request", isMention: false,
    author: { userId: "U1" }, raw: { ts: "4.000001", thread_ts: "1.000001" } });
  await waitFor(() => fixture.finished.length === 1);
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(fixture.posts, []);
});

function mockHistoryDeadline(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Node's native AbortSignal.timeout does not use the mocked JS timers.
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
}

test("Slack thread authorization cancellation settles a stalled config read", async (t) => {
  const stalled = Promise.withResolvers();
  const fixture = await threadContextApp(t, { background: true, loadCurrentConfig: async () => {
    stalled.resolve();
    return new Promise(() => undefined);
  } });
  fixture.send();
  await stalled.promise;
  let timeout;
  try {
    await Promise.race([fixture.app.shutdown(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Shutdown waited for stalled authorization")), 500);
    })]);
    assert.equal(fixture.calls.length, 0);
    assert.deepEqual(fixture.posts, []);
  } finally {
    clearTimeout(timeout);
  }
});

test("Slack thread failure delivery waits for config without an arbitrary deadline", async (t) => {
  mockHistoryDeadline(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let failed = false;
  const fixture = await threadContextApp(t, { loadCurrentConfig: async () => {
    if (failed) { entered.resolve(); await release.promise; }
    return {};
  }, runTurn: async () => { failed = true; throw new Error("request failed"); } });
  fixture.send();
  await entered.promise;
  try {
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fixture.finished.length, 0);
    assert.deepEqual(fixture.posts, []);
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fixture.finished.length, 1);
    assert.deepEqual(fixture.posts, ["Pipa failed: request failed"]);
  } finally { release.resolve(); }
});

test("shutdown cancels a pending failure-delivery config read without posting", async (t) => {
  const entered = Promise.withResolvers();
  let failed = false;
  const fixture = await threadContextApp(t, { loadCurrentConfig: async () => {
    if (!failed) return {};
    entered.resolve();
    return new Promise(() => {});
  }, runTurn: async () => { failed = true; throw new Error("request failed"); } });
  fixture.send();
  await entered.promise;
  await fixture.app.shutdown();
  assert.equal(fixture.finished.length, 1);
  assert.deepEqual(fixture.posts, []);
});

for (const reason of [new PipaStoppedError(), new PipaRestartingError()]) test(`Slack thread cancellation finishes silently for ${reason.constructor.name}`, async (t) => {
  const entered = Promise.withResolvers();
  const fixture = await threadContextApp(t, { loadCurrentConfig: async () => {
    entered.resolve();
    return new Promise(() => {});
  } });
  fixture.send();
  await entered.promise;
  fixture.app.stop(reason);
  await waitFor(() => fixture.finished.length === 1);
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(fixture.posts, []);
});

test("Slack thread config waits without an arbitrary deadline", async (t) => {
  mockHistoryDeadline(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = await threadContextApp(t, { loadCurrentConfig: async () => {
    entered.resolve(); await release.promise;
    return { botName: "Pipa", workingDirectory: "/work" };
  } });
  fixture.send();
  await entered.promise;
  try {
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fixture.finished.length, 0, "A slow config read is not a failed request");
    assert.equal(fixture.calls.length, 0);
    assert.deepEqual(fixture.posts, []);
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fixture.finished.length, 1);
    assert.equal(fixture.calls.length, 1);
    assert.deepEqual(fixture.posts, [{ markdown: "done" }]);
  } finally {
    release.resolve();
  }
});

test("closing a native-steering runner aborts every inflight local turn and drains them", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const signals = [];
  const aborts = [];
  const runner = createConversationRunner({ interruptPrevious: () => false,
    sessionStore: { get: () => null, set: async () => undefined },
    abortTurn: async (...args) => aborts.push(args),
    runTurn: async ({ signal, onSession }) => {
      signals.push(signal);
      await onSession("ses_native");
      entered.resolve();
      await Promise.race([release.promise, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
      await release.promise;
      signal.throwIfAborted();
    } });
  const first = runner.enqueue("A", {}).catch(() => undefined);
  await entered.promise;
  const queued = runner.enqueue("A", {}).catch(() => undefined);
  runner.close();
  let drained = false;
  const draining = runner.drain().then(() => { drained = true; });
  try {
    assert.equal(signals[0].aborted, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(drained, false);
    assert.deepEqual(aborts, []);
  } finally {
    // Also release the old implementation so a failing regression cannot hang cleanup.
    release.resolve();
  }
  await Promise.all([first, queued, draining]);
  assert.equal(signals.length, 1);
  assert.equal(drained, true);
});

test("Slack requests reject denied traffic and recheck authorization before admission", async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = await threadContextApp(t, { config: { allowedSlackChannelIds: ["C1"], allowedSlackUserIds: ["U1"] },
    loadCurrentConfig: async () => { entered.resolve(); await release.promise; return fixture.config; } });
  fixture.send("3.000001", { author: { userId: "U2" } });
  fixture.send("3.000001", { author: { userId: "B1", isBot: true }, raw: { ts: "3.000001", thread_ts: "1.000001", bot_id: "B1" } });
  fixture.send("3.000001", {}, { ...fixture.thread, id: "slack:C2:1.000001" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.reads.length, 0);
  fixture.send();
  await entered.promise;
  fixture.config.allowedSlackUserIds = ["U2"];
  release.resolve();
  await waitFor(() => fixture.finished.length === 1);
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(fixture.posts, []);
});

test("Slack requests check fresh authorization before admission", async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let current = { botName: "Pipa", workingDirectory: "/work", allowedSlackUserIds: ["U1"] };
  const fixture = await threadContextApp(t, { loadCurrentConfig: async () => {
    entered.resolve();
    await release.promise;
    return current;
  } });
  fixture.send();
  await entered.promise;
  current = { ...current, allowedSlackUserIds: ["U2"] };
  release.resolve();
  await waitFor(() => fixture.finished.length === 1);
  assert.equal(fixture.reads.length, 0);
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(fixture.posts, []);
});

test("Slack requests suppress queued subscribed failure after mention-only is enabled", async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  const fixture = await threadContextApp(t, { background: true, loadCurrentConfig: async () => {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    return fixture.config;
  } });
  fixture.send();
  await entered.promise;
  fixture.reply(fixture.thread, { id: "5.000001", text: "unmentioned queued request", author: { userId: "U1" },
    raw: { ts: "5.000001", thread_ts: "1.000001" } });
  await new Promise((resolve) => setImmediate(resolve));
  fixture.config.mentionOnly = true;
  release.resolve();
  await waitFor(() => fixture.finished.length === 2);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.reads.length, 0);
  assert.deepEqual(fixture.posts, [{ markdown: "done" }]);
});

test("Slack requests preserve thread identity when the raw timestamp is absent", async (t) => {
  const fixture = await threadContextApp(t);
  fixture.send("4.000001", { raw: { thread_ts: "1.000001" } });
  await waitFor(() => fixture.calls.length === 1);
  assert.equal(fixture.reads.length, 0);
  assert.equal(fixture.calls[0].contextEnvironment.PIPA_CURRENT_SLACK_THREAD_TS, "1.000001");
  assert.equal(fixture.calls[0].prompt, "current request");
});

for (const mode of ["shutdown", "replacement", "native steering"]) test(`Slack requests preserve queue order and thread independence without history during ${mode}`, async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  const fixture = await threadContextApp(t, { background: mode === "native steering", loadCurrentConfig: async () => {
    if (first) { first = false; entered.resolve(); await release.promise; }
    return fixture.config;
  } });
  fixture.send();
  await entered.promise;
  fixture.send("6.000001", { text: "<@U1> other thread" }, { ...fixture.thread, id: "slack:C2:1.000001" });
  await waitFor(() => fixture.calls.length === 1);
  assert.match(fixture.calls[0].prompt, /other thread$/u);
  if (mode === "shutdown") {
    fixture.app.stop();
    release.resolve();
    await fixture.app.shutdown();
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.posts.filter((post) => typeof post === "string" && /discussion/u.test(post)).length, 0);
    return;
  }
  fixture.send("5.000001", { text: "<@U1> newer request" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.reads.length, 0);
  release.resolve();
  await waitFor(() => fixture.calls.length === (mode === "replacement" ? 2 : 3));
  assert.match(fixture.calls.at(-1).prompt, /newer request$/u);
  assert.equal(fixture.calls.filter((input) => input.prompt.endsWith("current request")).length, mode === "replacement" ? 0 : 1);
  assert.equal(fixture.reads.length, 0);
  assert.ok(fixture.calls.every(input => ["current request", "other thread", "newer request"].includes(input.prompt)));
});

test("Slack shutdown cancels earlier native-steering authorization with a newer turn queued", async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = await threadContextApp(t, { background: true,
    abortTurn: () => assert.fail("V2 shutdown must not interrupt native sessions"),
    loadCurrentConfig: async () => {
      entered.resolve();
      await release.promise;
      return {};
    } });
  fixture.send();
  await entered.promise;
  fixture.send("5.000001");
  await new Promise((resolve) => setImmediate(resolve));
  let timeout;
  try {
    await Promise.race([fixture.app.shutdown(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Shutdown waited for authorization instead of cancelling it")), 500);
    })]);
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.reads.length, 0);
  } finally {
    clearTimeout(timeout);
    release.resolve();
  }
});

test("invalid display names still fail before Slack or OpenCode startup", async () => {
  let started = false;
  await assert.rejects(startPipa({ config: { botName: "A".repeat(36) }, checkSlackToken: async () => { started = true; }, startServer: async () => { started = true; } }), /Bot name/u);
  assert.equal(started, false);
});

for (const botName of ["🤖", "東京"]) test(`legacy ${botName} profile starts without commands grant and omits an unset model`, async (t) => {
  const paths = pipaPaths(await mkdtemp(path.join(os.tmpdir(), "pipa-legacy-name-")));
  await writePrivateJson(paths.config, { botName, workingDirectory: "/work", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", allowedSlackUserIds: ["U1"], allowedSlackChannelIds: ["C1"] });
  const before = await readFile(paths.config, "utf8");
  const warnings = [];
  const calls = [];
  const posts = [];
  let mention;
  let commands;
  let initialized = false;
  const app = await startPipa({ paths, checkSlackToken: async () => ({ ok: true, grantedScopes: slackBotScopes.filter(scope => scope !== "commands") }),
    warn: (message) => warnings.push(message),
    executor: { runTurn: async (input) => { calls.push(input); return { text: "Still working.", sessionId: "ses_legacy" }; }, stopAll() {} },
    chat: { onSlashCommand: (names) => { commands = names; }, onNewMention: (handler) => { mention = handler; }, onSubscribedMessage() {},
      initialize: async () => { initialized = true; }, shutdown: async () => undefined } });
  t.after(() => app.shutdown());
  assert.equal(initialized, true);
  assert.deepEqual(commands, ["/pipa"]);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /WARNING.*commands \(bot\)/u);
  const thread = { id: "slack:C1:1.0", channel: { isDM: false }, subscribe: async () => undefined,
    adapter: { addReaction: async () => undefined, removeReaction: async () => undefined }, post: async (payload) => posts.push(payload) };
  await mention(thread, { id: "1.0", text: "work", author: { userId: "U1" }, raw: {} });
  await waitFor(() => posts.length === 1);
  assert.deepEqual(posts, [{ markdown: "Still working." }]);
  assert.equal(calls.length, 1);
  assert.equal(Object.hasOwn(calls[0], "model"), false);
  assert.equal(await readFile(paths.config, "utf8"), before);
});

test("a delayed model read cannot let an older message supersede a newer one", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const handlers = {};
  const posts = [];
  const calls = [];
  let reads = 0;
  const config = { botName: "Pipa", workingDirectory: "/work", slackBotToken: "xoxb-test", slackAppToken: "xapp-test" };
  const app = await startPipa({ config, loadCurrentConfig: async () => {
    if (++reads === 1) { entered.resolve(); await release.promise; }
    return config;
  }, checkSlackToken: async () => ({ ok: true }),
  sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
  executor: { runTurn: async (input) => { calls.push(input.prompt); return { text: input.prompt, sessionId: "same" }; }, stopAll() {} },
  chat: { onNewMention: (fn) => { handlers.mention = fn; }, onSubscribedMessage: (fn) => { handlers.reply = fn; }, initialize: async () => undefined, shutdown: async () => undefined } });
  const thread = { id: "slack:C1:1.0", channel: { isDM: false }, subscribe: async () => undefined,
    adapter: { addReaction: async () => undefined, removeReaction: async () => undefined }, post: async (text) => posts.push(text) };
  const message = (id, text) => ({ id, text, author: { userId: "U1" }, raw: {} });
  await handlers.mention(thread, message("1.0", "older"));
  await entered.promise;
  await handlers.reply(thread, message("2.0", "newer"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  release.resolve();
  await waitFor(() => calls.length === 1);
  await app.shutdown();
  assert.deepEqual(calls, ["newer"], "A superseded config read must not reach the executor");
  assert.deepEqual(posts.at(-1), { markdown: "newer" });
});

test("v2 forwards background replies and native errors without another Slack message", async (t) => {
  const runtime = await createRuntimeFixture();
  t.after(() => runtime.teardown());
  const paths = pipaPaths(runtime.home);
  const handlers = {};
  const posts = [];
  let submitted;
  const config = { botName: "Pipa", workingDirectory: runtime.workspace, slackBotToken: "xoxb-test", slackAppToken: "xapp-test", allowedSlackChannelIds: ["C1"], defaultModel: false };
  await writePrivateJson(paths.config, config);
  const app = await startPipa({ paths, checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    executor: { capabilities: { backgroundResponses: true }, runTurn: async (input) => { submitted = input; await input.onSession("ses_background"); return { sessionId: "ses_background", pending: true }; }, stopAll() {} },
    chat: { onNewMention: (fn) => { handlers.mention = fn; }, onSubscribedMessage() {}, initialize: async () => undefined, shutdown: async () => undefined } });
  t.after(() => app.shutdown());
  const thread = { id: "slack:C1:1.0", channel: { isDM: false }, subscribe: async () => undefined,
    adapter: { addReaction: async () => undefined, removeReaction: async () => undefined }, post: async (payload) => posts.push(payload) };
  await handlers.mention(thread, { id: "1.0", text: "render", author: { userId: "U1" }, raw: {} });
  await waitFor(() => submitted);
  assert.equal(submitted.defaultModel, false);
  assert.equal(typeof submitted.onResponse, "function");
  await submitted.onError(Object.assign(new Error("Native tool could not open the file."), { type: "tool.failure", response: { body: "not message text" } }), new AbortController().signal);
  await submitted.onResponse({ sessionId: "ses_background", text: "Rendering; I will verify it." }, new AbortController().signal);
  await submitted.onResponse({ sessionId: "ses_background", text: "Render verified." }, new AbortController().signal);
  assert.deepEqual(posts, ["Pipa failed: Native tool could not open the file.", { markdown: "Rendering; I will verify it." }, { markdown: "Render verified." }]);
  config.allowedSlackUserIds = ["U2"];
  await writePrivateJson(paths.config, config);
  await submitted.onResponse({ sessionId: "ses_background", text: "Requester no longer allowed." }, new AbortController().signal);
  await submitted.onError(new Error("Requester no longer allowed."), new AbortController().signal);
  assert.equal(posts.length, 3);
  config.allowedSlackUserIds = [];
  config.allowedSlackChannelIds = ["C2"];
  await writePrivateJson(paths.config, config);
  await submitted.onResponse({ sessionId: "ses_background", text: "No longer allowed." }, new AbortController().signal);
  await submitted.onError(new Error("No longer allowed."), new AbortController().signal);
  assert.equal(posts.length, 3);
  app.stop();
  await submitted.onResponse({ sessionId: "ses_background", text: "Stopped." }, new AbortController().signal);
  await submitted.onError(new Error("Stopped."), new AbortController().signal);
  assert.equal(posts.length, 3);
});

test("v2 restores thread subscriptions without attaching old background work", async (t) => {
  const watched = [];
  const posts = [];
  const thread = { id: "slack:C1:1.0", subscribe: async () => undefined, post: async (payload) => posts.push(payload) };
  const app = await startPipa({ config: { botName: "Pipa", workingDirectory: "/work", slackBotToken: "xoxb-test", slackAppToken: "xapp-test" }, checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [thread.id], get: () => "ses_restored" },
    executor: { capabilities: { backgroundResponses: true }, followSession: async (input) => watched.push(input), stopAll() {} },
    chat: { thread: () => thread, onNewMention() {}, onSubscribedMessage() {}, initialize: async () => undefined, shutdown: async () => undefined } });
  t.after(() => app.shutdown());
  assert.deepEqual(watched, []);
  assert.deepEqual(posts, []);
});

test("v2 background replies clear pending eyes and acknowledge only the latest message", async (t) => {
  let mention;
  const turns = [];
  const reactions = [];
  const app = await startPipa({
    config: { botName: "Pipa", workingDirectory: "/work", slackBotToken: "xoxb-test", slackAppToken: "xapp-test" },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => "ses_native", set: async () => undefined },
    executor: { capabilities: { backgroundResponses: true }, runTurn: async (input) => { turns.push(input); return { pending: true, sessionId: "ses_native" }; }, stopAll() {} },
    chat: { onNewMention: (fn) => { mention = fn; }, onSubscribedMessage() {}, initialize: async () => undefined, shutdown: async () => undefined },
  });
  t.after(() => app.shutdown());
  const thread = { id: "slack:C1:1.0", channel: { isDM: false }, subscribe: async () => undefined, post: async () => undefined,
    adapter: { addReaction: async (_thread, id, emoji) => reactions.push(["add", id, emoji]), removeReaction: async (_thread, id, emoji) => reactions.push(["remove", id, emoji]) } };
  mention(thread, { id: "1.0", text: "render", author: { userId: "U1" }, raw: {} });
  await waitFor(() => turns.length === 1);
  mention(thread, { id: "2.0", text: "use blue", author: { userId: "U1" }, raw: {} });
  await waitFor(() => turns.length === 2);
  assert.deepEqual(reactions, [["add", "1.0", "eyes"], ["add", "2.0", "eyes"]]);
  await turns[1].onResponse({ text: "Done", sessionId: "ses_native" }, new AbortController().signal);
  assert.deepEqual(reactions.slice(2), [["remove", "1.0", "eyes"], ["remove", "2.0", "eyes"], ["add", "2.0", "white_check_mark"]]);
});

test("closing a native-steering runner does not interrupt attached OpenCode work", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const interrupted = [];
  const runner = createConversationRunner({ interruptPrevious: () => false,
    sessionStore: { get: () => "ses_native", set: async () => undefined },
    abortTurn: async (id) => interrupted.push(id),
    runTurn: async () => { entered.resolve(); await release.promise; return { pending: true, sessionId: "ses_native" }; } });
  const turn = runner.enqueue("slack:C1:1.0", {}).catch(() => undefined);
  await entered.promise;
  runner.close();
  release.resolve();
  await turn;
  await runner.drain();
  assert.deepEqual(interrupted, []);
});

test("native steering serializes admission without cancelling OpenCode execution", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  let firstSignal;
  const runner = createConversationRunner({ interruptPrevious: () => false,
    sessionStore: { get: () => null, set: async () => undefined },
    abortTurn: async () => assert.fail("Steering must not interrupt native work"),
    runTurn: async ({ prompt, signal, onSession, sessionId }) => {
      calls.push({ prompt, sessionId });
      if (prompt === "render") { firstSignal = signal; entered.resolve(); await release.promise; await onSession("ses_native"); }
      return { pending: true, sessionId: "ses_native" };
    } });
  const first = runner.enqueue("slack:C1:1.0", { prompt: "render" });
  await entered.promise;
  const second = runner.enqueue("slack:C1:1.0", { prompt: "use the other thumbnail" });
  const third = runner.enqueue("slack:C1:1.0", { prompt: "and keep the captions" });
  assert.equal(firstSignal.aborted, false);
  release.resolve();
  await Promise.all([first, second, third]);
  assert.deepEqual(calls, [{ prompt: "render", sessionId: null }, { prompt: "use the other thumbnail", sessionId: "ses_native" }, { prompt: "and keep the captions", sessionId: "ses_native" }]);
  runner.close();
  await runner.drain();
});

test("init saves only config and validates inputs before replacing it", async (t) => {
  const runtime = await createRuntimeFixture();
  t.after(() => runtime.teardown());
  const paths = pipaPaths(runtime.home);
  const legacyManifest = path.join(paths.directory, "slack-manifest.json");
  const legacyContents = '{ "custom": true }\n';
  const input = { botName: "Local Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: runtime.workspace };
  const valid = { paths, environment: runtime.env, checkOpenCode: async () => "1.0.0", checkSlackAppToken: async () => ({ ok: true }), checkSlackToken: async () => ({ ok: true }) };
  await initializePipa(input, valid);
  assert.equal(JSON.parse(await readFile(paths.config, "utf8")).botName, "Local Pipa");
  await assert.rejects(readFile(legacyManifest), { code: "ENOENT" });

  await writeFile(legacyManifest, legacyContents);
  await initializePipa({ ...input, botName: "Renamed Pipa" }, valid);
  const before = await readFile(paths.config, "utf8");
  assert.equal(JSON.parse(before).botName, "Renamed Pipa");
  assert.equal(await readFile(legacyManifest, "utf8"), legacyContents);

  await assert.rejects(initializePipa({ ...input, botName: "Invalid\nName" }, {
    ...valid, checkOpenCode: async () => assert.fail("Init checked OpenCode before validating the bot name."),
  }), /Bot name must be 1 to 35 characters on one line/u);
  const file = path.join(runtime.home, "not-a-directory");
  await writeFile(file, "x");
  const failures = [
    () => initializePipa({ ...input, workingDirectory: file }, valid),
    () => initializePipa(input, { ...valid, checkOpenCode: async () => { throw new Error("OpenCode missing"); } }),
    () => initializePipa(input, { ...valid, checkOpenCode: async () => "3.0.0" }),
    () => initializePipa(input, { ...valid, checkSlackAppToken: async () => { throw new Error("app rejected"); } }),
    () => initializePipa({ ...input, slackBotToken: "xoxb-rejected" }, { ...valid, checkSlackToken: async () => { throw new Error("bot rejected"); } }),
  ];
  for (const fail of failures) {
    await assert.rejects(fail());
    assert.equal(await readFile(paths.config, "utf8"), before);
    assert.equal(await readFile(legacyManifest, "utf8"), legacyContents);
  }
  assert.doesNotMatch(before.replace("xapp-test", "").replace("xoxb-test", ""), /xoxb|xapp/u);
});

for (const version of ["OpenCode v1.19.0", "OpenCode 2.0.29"]) test(`init accepts qualified CLI identity: ${version}`, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-init-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await initializePipa({ botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: home }, {
    paths: pipaPaths(home), checkOpenCode: async () => version,
    checkSlackAppToken: async () => ({ ok: true }), checkSlackToken: async () => ({ ok: true }),
  });
  assert.equal(JSON.parse(await readFile(pipaPaths(home).config, "utf8")).botName, "Pipa");
});

for (const readiness of ["ready", "auth", "workspace"]) test(`U1 Socket v2 ${readiness} checks readiness without migration calls and preserves state`, async (t) => {
  const runtime = await createRuntimeFixture();
  t.after(() => runtime.teardown());
  const paths = pipaPaths(runtime.home);
  const config = { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: runtime.workspace };
  await writePrivateJson(paths.config, config);
  await writePrivateJson(paths.sessions, { "slack:C1:1": "ses_history" });
  await writePrivateJson(paths.routines, { version: 1, routines: [] });
  const files = [paths.config, paths.sessions, paths.routines];
  const before = await Promise.all(files.map((file) => readFile(file, "utf8")));
  const events = [];
  const requests = [];
  const starting = startPipaRuntime({
    paths, config, checkSlackToken: async () => ({ ok: true }),
    chat: { onNewMention() {}, onSubscribedMessage() {},
      async initialize() { events.push("initialized"); }, async shutdown() {},
      thread(id) { return { async subscribe() { events.push(id); } }; } },
    createExecutor: ({ connection }) => {
      assert.equal(connection.major, 2);
      return { stopAll() {} };
    },
    createRoutineScheduler: () => ({ start() { events.push("scheduler"); }, stop() {}, async drain() {} }),
    startServer: (config, options) => startSocketOpenCodeServer(config, { ...options,
      attachUrl: "http://localhost:5555", environment: {},
      fetch: async (url) => {
        const pathname = new URL(url).pathname;
        requests.push(pathname);
        if (pathname === "/global/health") return new Response("<html>");
        if (pathname === "/api/info") return readiness === "auth" ? Response.json({}, { status: 401 })
          : Response.json({ version: "2.0.29", pid: 1, urls: [], paths: { tmp: "/tmp" } });
        assert.equal(pathname, "/api/location");
        assert.equal(new URL(url).searchParams.get("location[directory]"), runtime.workspace);
        return Response.json({ directory: readiness === "workspace" ? runtime.home : runtime.workspace,
          project: { id: "prj_test", directory: runtime.workspace, canonical: runtime.workspace } });
      },
    }),
  });
  if (readiness === "ready") {
    const app = await starting;
    t.after(() => app.shutdown());
    assert.deepEqual(events, ["slack:C1:1", "initialized", "scheduler"]);
  } else {
    await assert.rejects(starting, readiness === "auth" ? /authentication/iu : /workspace identity mismatch/iu);
    assert.deepEqual(events, []);
  }
  assert.deepEqual(requests, ["/global/health", "/api/info", ...(readiness === "auth" ? [] : ["/api/location"])]);
  assert.deepEqual(await Promise.all(files.map((file) => readFile(file, "utf8"))), before);
});

test("U1 init attached identity ignores local CLI and preserves config on auth failure", async (t) => {
  const runtime = await createRuntimeFixture();
  t.after(() => runtime.teardown());
  const paths = pipaPaths(runtime.home);
  const input = { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: runtime.workspace };
  const options = { paths, environment: { PIPA_OPENCODE_ATTACH_URL: "http://localhost:5555" },
    checkOpenCode: () => assert.fail("must not read local version"), checkSlackAppToken: async () => ({}), checkSlackToken: async () => ({}) };
  await initializePipa(input, { ...options, fetch: async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/global/health") return new Response("<html>");
    if (pathname === "/api/info") return Response.json({ version: "2.0.29", pid: 1, urls: [], paths: { tmp: "/tmp" } });
    assert.equal(pathname, "/api/location");
    return Response.json({ directory: runtime.workspace, project: { id: "prj_test", directory: runtime.workspace, canonical: runtime.workspace } });
  } });
  const before = await readFile(paths.config, "utf8");
  await assert.rejects(initializePipa(input, { ...options, fetch: async () => Response.json({}, { status: 401 }) }), /authentication/iu);
  assert.equal(await readFile(paths.config, "utf8"), before);
});

test("Slack auth errors never include the token", async () => {
  await assert.rejects(
    checkSlackToken("xoxb-super-secret", async () => ({ ok: false, json: async () => ({ ok: false, error: "invalid_auth" }) })),
    (error) => error.message === "Slack rejected the bot token." && !error.message.includes("super-secret"),
  );
  await assert.rejects(
    checkSlackAppToken("xapp-super-secret", async () => ({ ok: false, json: async () => ({ ok: false, error: "invalid_auth" }) })),
    (error) => error.message === "Slack rejected the app token." && !error.message.includes("super-secret"),
  );
  await assert.rejects(
    checkSlackAppToken("xapp-super-secret", async () => ({ ok: true, json: async () => ({ ok: false, error: "missing_scope" }) })),
    /connections:write.*app-level/u,
  );
});

test("Slack bot checks normalize granted scopes from headers and response metadata", async () => {
  const fromHeader = await checkSlackToken("xoxb-test", async () => ({
    ok: true,
    headers: { get: (name) => name === "x-oauth-scopes" ? " channels:read,assistant:write, channels:read " : null },
    json: async () => ({ ok: true }),
  }));
  assert.deepEqual(fromHeader.grantedScopes, ["channels:read", "assistant:write"]);

  const fromMetadata = await checkSlackToken("xoxb-test", async () => ({
    ok: true,
    headers: { get: () => null },
    json: async () => ({ ok: true, response_metadata: { scopes: ["assistant:write", " channels:read "] } }),
  }));
  assert.deepEqual(fromMetadata.grantedScopes, ["assistant:write", "channels:read"]);

  for (const responseMetadata of [undefined, { scopes: "not-a-list" }, { scopes: ["channels:read", 42] }]) {
    const result = await checkSlackToken("xoxb-test", async () => ({
      ok: true,
      headers: { get: () => null },
      json: async () => ({ ok: true, response_metadata: responseMetadata }),
    }));
    assert.equal(result.grantedScopes, undefined);
  }
});

test("init and start warn about known missing Slack scopes without blocking", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-scopes-"));
  const paths = pipaPaths(home);
  const warnings = [];
  let checks = 0;
  const checkSlackToken = async () => {
    const missing = checks++ === 0 ? "channels:read" : "assistant:write";
    return { ok: true, grantedScopes: slackBotScopes.filter(scope => scope !== missing) };
  };
  await initializePipa({
    botName: "Pipa",
    slackAppToken: "xapp-test",
    slackBotToken: "xoxb-test",
    workingDirectory: home,
  }, {
    paths,
    checkOpenCode: async () => "1.0.0",
    checkSlackAppToken: async () => ({ ok: true }),
    checkSlackToken,
    warn: (message) => warnings.push(message),
  });
  assert.equal(JSON.parse(await readFile(paths.config, "utf8")).botName, "Pipa");

  const app = await startPipa({
    chat: { onNewMention() {}, onSubscribedMessage() {}, async initialize() {}, async shutdown() {} },
    executor: { runTurn: async () => undefined, stopAll() {} },
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    checkSlackToken,
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: home },
    warn: (message) => warnings.push(message),
  });
  await app.shutdown();

  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /⚠ WARNING.*Public-channel names.*channels:read \(bot\)/u);
  assert.equal(warnings[1], "Still available: Public-channel text requests and replies.");
  assert.doesNotMatch(warnings.join("\n"), /assistant:write|reinstall|reauthorize/u);
});

test("complete or unknown Slack scope metadata does not warn", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-scopes-"));
  for (const grantedScopes of [slackBotScopes, slackBotScopes.filter(scope => scope !== "assistant:write"), [...slackBotScopes, "canvases:read", "canvases:write", "unrelated:extra"], undefined]) {
    const warnings = [];
    await initializePipa({
      botName: "Pipa",
      slackAppToken: "xapp-test",
      slackBotToken: "xoxb-test",
      workingDirectory: home,
    }, {
      paths: pipaPaths(home),
      checkOpenCode: async () => "1.0.0",
      checkSlackAppToken: async () => ({ ok: true }),
      checkSlackToken: async () => ({ ok: true, grantedScopes }),
      warn: (message) => warnings.push(message),
    });
    assert.deepEqual(warnings, []);
  }
});

test("missing commands scope explains the existing-app upgrade without blocking ordinary mentions", async () => {
  const warnings = [];
  const delivery = await deliveryApp({ text: "Still working." }, { slackAuth: { ok: true, grantedScopes: slackBotScopes.filter(scope => scope !== "commands") }, warn: (message) => warnings.push(message) });
  await delivery.mention();
  await waitFor(() => delivery.posts.length === 1);
  assert.deepEqual(delivery.posts, [{ markdown: "Still working." }]);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /WARNING.*Model slash commands unavailable.*commands \(bot\)/u);
  assert.doesNotMatch(warnings[0], /reinstall|reauthorize/u);
  assert.match(warnings[1], /Public-channel text requests and replies/u);
  await delivery.app.shutdown();
});

test("Slack permission notices cover every generated bot capability without treating defaults as requirements", async () => {
  assert.deepEqual(createManifest("Pipa").oauth_config.scopes.bot, slackBotScopes);
  assert.deepEqual(createManifest("Pipa").oauth_config.scopes.user, ["files:read", "files:write"]);
  const impacts = {
    "chat:write": /ERROR.*cannot send text replies/u,
    "app_mentions:read": /ERROR.*Mention events unavailable/u,
    "channels:history": /WARNING.*Unmentioned public-channel follow-ups and preceding thread context unavailable/u,
    "groups:history": /WARNING.*Unmentioned private-channel follow-ups and preceding thread context unavailable/u,
    "channels:read": /WARNING.*Public-channel names unavailable/u,
    "groups:read": /WARNING.*Private-channel names unavailable/u,
    commands: /WARNING.*Model slash commands unavailable/u,
    "files:read": /WARNING.*Incoming file contents unavailable/u,
    "files:write": /WARNING.*File uploads unavailable/u,
    "reactions:write": /WARNING.*Receipt and result reactions unavailable/u,
    "users:read": /WARNING.*User names and profiles unavailable/u,
  };
  for (const [scope, impact] of Object.entries(impacts)) {
    const warnings = [];
    const delivery = await deliveryApp({}, { slackAuth: { ok: true, grantedScopes: slackBotScopes.filter(value => value !== scope) }, warn: value => warnings.push(value) });
    await delivery.app.shutdown();
    assert.match(warnings[0], impact, scope);
    assert.ok(warnings[0].includes(`${scope} (bot)`), scope);
    assert.match(warnings[0], /ask your Slack app admin/iu);
    assert.doesNotMatch(warnings.join("\n"), /INFO|Missing:|Next:|Help:|reinstall|provider|model error/u);
  }
});

test("Slack permission notices combine related losses and honor status alternatives and unknown grants", async () => {
  const cases = [
    { scopes: slackBotScopes.filter(scope => !["files:write", "reactions:write", "groups:history"].includes(scope)), count: 4 },
    { scopes: ["assistant:write"], count: 11 },
    { scopes: [], count: 12 },
    { scopes: undefined, count: 0 },
  ];
  for (const { scopes, count } of cases) {
    const warnings = [];
    const delivery = await deliveryApp({}, { slackAuth: { ok: true, grantedScopes: scopes }, warn: value => warnings.push(value) });
    await delivery.app.shutdown();
    assert.equal(warnings.length, count);
    const text = warnings.join("\n");
    if (count === 4) {
      assert.equal((text.match(/groups:history/gu) ?? []).length, 1);
      assert.equal((text.match(/Still available:/gu) ?? []).length, 1);
      assert.match(warnings[0], /File uploads/u);
      assert.match(warnings[1], /reactions/u);
      assert.match(warnings[2], /private-channel/u);
    }
    if (count >= 11) {
      assert.match(warnings[0], /ERROR.*text replies/u);
      assert.doesNotMatch(text, /Still available/u);
      assert.equal(text.includes("Processing status unavailable"), scopes.length === 0);
    }
  }
});

test("missing optional Slack grants and status failures do not block mentions or subscribed replies", async () => {
  for (const startTyping of [() => { throw new Error("missing_scope"); }, async () => { throw new Error("missing_scope"); }]) {
    const warnings = [];
    const delivery = await deliveryApp({ text: "Reply delivered." }, {
      startTyping, failReactions: true,
      slackAuth: { ok: true, grantedScopes: slackBotScopes.filter(scope => !["assistant:write", "reactions:write"].includes(scope)) },
      warn: value => warnings.push(value),
    });
    const noticeCount = warnings.length;
    await delivery.mention();
    await waitFor(() => delivery.posts.length === 1);
    await delivery.reply();
    await waitFor(() => delivery.posts.length === 2);
    assert.deepEqual(delivery.posts, [{ markdown: "Reply delivered." }, { markdown: "Reply delivered." }]);
    assert.equal(warnings.length, noticeCount, "scope notices must not repeat per message");
    assert.doesNotMatch(warnings.join("\n"), /assistant:write|Processing status/u);
    await delivery.app.shutdown();
  }
});

test("Slack permission notices do not rewrite provider failures", async () => {
  const warnings = [];
  const delivery = await deliveryApp(new Error("Bedrock model unavailable"), {
    slackAuth: { ok: true, grantedScopes: slackBotScopes.filter(scope => scope !== "files:write") },
    warn: value => warnings.push(value),
  });
  await delivery.mention();
  await waitFor(() => delivery.posts.length === 1);
  assert.deepEqual(delivery.posts, ["Pipa failed: Bedrock model unavailable"]);
  assert.match(warnings[0], /File uploads unavailable/u);
  assert.doesNotMatch(warnings.join("\n"), /Bedrock|provider|assistant:write/u);
  await delivery.app.shutdown();
});

test("a throwing Slack notice callback stops notices without blocking startup or replies", async () => {
  let notices = 0;
  const delivery = await deliveryApp({ text: "Reply delivered." }, {
    slackAuth: { ok: true, grantedScopes: ["assistant:write"] },
    warn: () => { notices++; throw new Error("notice sink unavailable"); },
  });
  assert.equal(notices, 1);
  await delivery.mention();
  await waitFor(() => delivery.posts.length === 1);
  assert.deepEqual(delivery.posts, [{ markdown: "Reply delivered." }]);
  assert.equal(notices, 1);
  await delivery.app.shutdown();
});

test("starts and health-checks OpenCode before Slack, then stops only the owned server", async () => {
  const events = [];
  const controller = new AbortController();
  let stopServer;
  let failServer;
  let serverStopped = false;
  const serverWait = new Promise((resolve, reject) => {
    stopServer = resolve;
    failServer = reject;
  });
  const server = {
    baseUrl: "http://127.0.0.1:54321",
    connection: { major: 1, version: "1.19.0", headers: { authorization: "synthetic" } },
    owned: true,
    wait: () => serverWait,
    fail: failServer,
    stop() { if (!serverStopped) { serverStopped = true; events.push("server:stop"); stopServer(); } },
  };
  const chat = {
    onNewMention() {},
    onSubscribedMessage() {},
    async initialize() { events.push("slack:init"); },
    async shutdown() { events.push("slack:stop"); },
  };
  const app = await startPipa({
    signal: controller.signal,
    chat,
    state: { connect: async () => undefined },
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    checkSlackToken: async () => ({ ok: true }),
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
    startServer: async (_config, options) => {
      assert.equal(options.signal, controller.signal);
      events.push("server:ready");
      return server;
    },
    createExecutor: ({ artifactRoot, baseUrl, onFatal, connection }) => {
      events.push(`executor:${baseUrl}`);
      assert.equal(artifactRoot, path.join("/work", ".pipa", "artifacts"));
      assert.equal(onFatal, undefined, "Request failures must not stop the server");
      assert.equal(connection, server.connection);
      return { runTurn: async () => undefined, stopAll: () => events.push("executor:stop") };
    },
  });

  assert.deepEqual(events.slice(0, 3), ["server:ready", "executor:http://127.0.0.1:54321", "slack:init"]);
  assert.deepEqual(app.server, { baseUrl: server.baseUrl, owned: true });
  await app.shutdown();
  assert.deepEqual(events.slice(-3), ["executor:stop", "slack:stop", "server:stop"]);
});

test("stops an owned server when executor construction fails", async () => {
  let stopped = false;
  let finish;
  const wait = new Promise((resolve) => finish = resolve);
  await assert.rejects(startPipa({
    chat: {},
    sessionStore: {},
    checkSlackToken: async () => ({ ok: true }),
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
    startServer: async () => ({
      baseUrl: "http://127.0.0.1:54321",
      owned: true,
      wait: () => wait,
      stop() { stopped = true; finish(); },
    }),
    createExecutor: () => { throw new Error("executor setup failed"); },
  }), /executor setup failed/u);
  assert.equal(stopped, true);
});

test("bounds executor-setup cleanup when an owned server never reports exit", async () => {
  const startedAt = Date.now();
  await assert.rejects(startPipa({
    chat: {},
    sessionStore: {},
    shutdownTimeoutMs: 5,
    checkSlackToken: async () => ({ ok: true }),
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
    startServer: async () => ({
      baseUrl: "http://127.0.0.1:54321",
      owned: true,
      wait: async () => new Promise(() => undefined),
      stop() {},
    }),
    createExecutor: () => { throw new Error("executor setup failed"); },
  }), /executor setup failed/u);
  assert.ok(Date.now() - startedAt < 100);
});

test("conversation runner interrupts one thread, reuses its session, and overlaps other threads", async () => {
  const events = [];
  const sessions = new Map();
  const active = new Map();
  const sessionStore = {
    get: (key) => sessions.get(key) ?? null,
    async set(key, value) { events.push(`save:${key}:${value}`); sessions.set(key, value); },
  };
  const runner = createConversationRunner({
    sessionStore,
    abortTurn: async (sessionId) => events.push(`abort:${sessionId}`),
    runTurn: async ({ prompt, sessionId, onSession, signal }) => {
      const selectedSessionId = sessionId ?? `ses_${prompt === "other" ? "other" : "A"}`;
      events.push(`start:${prompt}:${sessionId}`);
      await onSession(selectedSessionId);
      if (prompt === "one" || prompt === "other") {
        await new Promise((resolve, reject) => {
          active.set(selectedSessionId, { resolve, reject });
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      events.push(`end:${prompt}`);
      return { text: prompt, sessionId: selectedSessionId };
    },
  });

  const delivered = [];
  const failed = [];
  const first = runner.enqueue("A", { prompt: "one", deliver: (result) => delivered.push(result.text), deliverFailure: (error) => failed.push(error) });
  const other = runner.enqueue("B", { prompt: "other" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["start:one:null", "save:A:ses_A", "start:other:null", "save:B:ses_other"]);
  const second = runner.enqueue("A", { prompt: "two", deliver: (result) => delivered.push(result.text) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(events.join("|"), /abort:ses_A\|start:two:ses_A/u);
  active.get("ses_other").resolve();
  await other;
  assert.equal((await first).superseded, true);
  assert.equal((await second).text, "two");
  assert.deepEqual(delivered, ["two"]);
  assert.deepEqual(failed, []);
});

test("conversation runner interrupts before OpenCode selects a session", async () => {
  const runner = createConversationRunner({
    sessionStore: { get: () => null, set: async () => undefined },
    runTurn: async ({ prompt, signal }) => {
      if (prompt === "one") await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      return { text: prompt, sessionId: "ses_1" };
    },
  });
  const first = runner.enqueue("A", { prompt: "one" });
  await new Promise((resolve) => setImmediate(resolve));
  const second = runner.enqueue("A", { prompt: "two" });
  assert.equal((await first).superseded, true);
  assert.equal((await second).text, "two");
});

test("conversation runner skips an intermediate turn when aborts finish out of order", async () => {
  let finishFirstAbort;
  let aborts = 0;
  const prompts = [];
  const runner = createConversationRunner({
    sessionStore: { get: () => null, set: async () => undefined },
    abortTurn: async () => {
      aborts += 1;
      if (aborts === 1) await new Promise((resolve) => finishFirstAbort = resolve);
    },
    runTurn: async ({ prompt, signal, onSession }) => {
      prompts.push(prompt);
      await onSession("ses_1");
      if (prompt === "A") await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      return { text: prompt, sessionId: "ses_1" };
    },
  });

  const first = runner.enqueue("thread", { prompt: "A" });
  await new Promise((resolve) => setImmediate(resolve));
  const second = runner.enqueue("thread", { prompt: "B" });
  const third = runner.enqueue("thread", { prompt: "C" });
  finishFirstAbort();

  assert.equal((await first).superseded, true);
  assert.equal((await second).superseded, true);
  assert.equal((await third).text, "C");
  assert.deepEqual(prompts, ["A", "C"]);
});

test("conversation runner starts typing once for active turns and ignores typing failures", async () => {
  const typing = [];
  const runner = createConversationRunner({
    sessionStore: { get: () => null, set: async () => undefined },
    runTurn: async ({ prompt }) => ({ text: prompt, sessionId: `ses_${prompt}` }),
  });
  assert.equal((await runner.enqueue("A", { prompt: "one", startTyping: () => typing.push("one") })).text, "one");
  assert.equal((await runner.enqueue("A", { prompt: "two", startTyping: () => { throw new Error("typing unavailable"); } })).text, "two");
  assert.equal((await runner.enqueue("B", { prompt: "three", startTyping: async () => { throw new Error("typing unavailable"); } })).text, "three");
  assert.deepEqual(typing, ["one"]);
});

test("failed turns release the conversation tail", async () => {
  let calls = 0;
  const runner = createConversationRunner({
    sessionStore: { get: () => null, set: async () => undefined },
    runTurn: async () => {
      calls += 1;
      if (calls === 1) throw new Error("failed");
      return { text: "recovered", sessionId: "ses_2" };
    },
  });
  await assert.rejects(runner.enqueue("A", { prompt: "one" }), /failed/u);
  assert.equal((await runner.enqueue("A", { prompt: "two" })).text, "recovered");
  assert.equal(calls, 2);
});

test("failed delivery releases the conversation tail", async () => {
  let signalDeliveryStarted;
  const deliveryStarted = new Promise((resolve) => signalDeliveryStarted = resolve);
  const runner = createConversationRunner({
    sessionStore: { get: () => null, set: async () => undefined },
    runTurn: async ({ prompt }) => ({ text: prompt, sessionId: `ses_${prompt}` }),
  });
  const first = runner.enqueue("A", {
    prompt: "one",
    deliver: async () => {
      signalDeliveryStarted();
      throw new Error("delivery failed");
    },
  });
  await deliveryStarted;
  const second = runner.enqueue("A", { prompt: "two" });
  await assert.rejects(first, /delivery failed/u);
  await second;
});

test("failed replacement turns do not overwrite the persisted session", async () => {
  let saved;
  const runner = createConversationRunner({
    sessionStore: { get: () => "ses_old", set: async (_, sessionId) => saved = sessionId },
    runTurn: async ({ sessionId }) => {
      assert.equal(sessionId, "ses_old");
      throw new Error("replacement failed");
    },
  });
  await assert.rejects(runner.enqueue("A", { prompt: "continue" }), /replacement failed/u);
  assert.equal(saved, undefined);
});

test("a conversation preserves a newer authoritative thread binding", async () => {
  const sessions = new Map([["A", "ses_original"]]);
  const started = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const runner = createConversationRunner({
    sessionStore: {
      get: key => sessions.get(key),
      set: async (key, id) => sessions.set(key, id),
    },
    async runTurn({ prompt, sessionId, onSession }) {
      if (prompt === "first") {
        started.resolve(sessionId);
        await finished.promise;
      }
      await onSession(sessionId);
      return { text: prompt, sessionId };
    },
  });
  const first = runner.enqueue("A", { prompt: "first" });
  assert.equal(await started.promise, "ses_original");
  sessions.set("A", "ses_current");
  finished.resolve();
  await first;
  assert.equal(sessions.get("A"), "ses_current");
  assert.equal((await runner.enqueue("A", { prompt: "next" })).sessionId, "ses_current");
});

test("replacement during session persistence suppresses stale delivery", async () => {
  let finishSave;
  let saveStarted;
  let saves = 0;
  const saving = new Promise((resolve) => saveStarted = resolve);
  const delivered = [];
  const runner = createConversationRunner({
    sessionStore: {
      get: () => null,
      set: async () => {
        saves += 1;
        if (saves > 1) return;
        saveStarted();
        await new Promise((resolve) => finishSave = resolve);
      },
    },
    runTurn: async ({ prompt }) => ({ text: prompt, sessionId: "ses_1" }),
  });
  const first = runner.enqueue("A", { prompt: "one", deliver: ({ text }) => delivered.push(text) });
  await saving;
  const second = runner.enqueue("A", { prompt: "two", deliver: ({ text }) => delivered.push(text) });
  finishSave();

  assert.equal((await first).superseded, true);
  await second;
  assert.deepEqual(delivered, ["two"]);
});

test("shutdown during session persistence reports the turn as stopped", async () => {
  let finishSave;
  let saveStarted;
  const saving = new Promise((resolve) => saveStarted = resolve);
  const failures = [];
  const runner = createConversationRunner({
    sessionStore: {
      get: () => null,
      set: async () => {
        saveStarted();
        await new Promise((resolve) => finishSave = resolve);
      },
    },
    runTurn: async () => ({ text: "done", sessionId: "ses_1" }),
  });
  const active = runner.enqueue("A", { prompt: "one", deliverFailure: (error) => failures.push(error) });
  await saving;
  runner.close();
  finishSave();

  const result = await active;
  assert.ok(result.error instanceof PipaStoppedError);
  assert.deepEqual(failures, [result.error]);
});

test("closing the runner prevents queued turns from starting", async () => {
  let release;
  const prompts = [];
  const failures = [];
  const typing = [];
  const runner = createConversationRunner({
    sessionStore: { get: () => null, set: async () => undefined },
    runTurn: async ({ prompt }) => {
      prompts.push(prompt);
      await new Promise((resolve) => release = resolve);
      return { text: prompt, sessionId: "ses_1" };
    },
  });
  const active = runner.enqueue("A", { prompt: "active" });
  const queued = runner.enqueue("A", { prompt: "queued", startTyping: (status) => typing.push(status), deliverFailure: async (error) => failures.push(error) });
  await new Promise((resolve) => setImmediate(resolve));
  runner.close();
  release();
  await active;
  const result = await queued;
  assert.equal(result.error, failures[0]);
  assert.ok(result.error instanceof PipaStoppedError);
  const late = await runner.enqueue("B", { prompt: "late", startTyping: (status) => typing.push(status), deliverFailure: async (error) => failures.push(error) });
  assert.equal(late.error, failures[1]);
  assert.ok(late.error instanceof PipaStoppedError);
  assert.deepEqual(prompts, ["active"]);
  assert.deepEqual(typing, []);
});

test("closing the runner aborts its active OpenCode session before draining", async () => {
  const aborted = [];
  const runner = createConversationRunner({
    sessionStore: { get: () => "ses_1", set: async () => undefined },
    abortTurn: async (sessionId) => aborted.push(sessionId),
    runTurn: async ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  });
  const active = runner.enqueue("A", { prompt: "active", deliverFailure: () => undefined });
  await new Promise((resolve) => setImmediate(resolve));
  runner.close();

  assert.deepEqual(aborted, ["ses_1"]);
  await runner.drain();
  assert.ok((await active).error instanceof PipaStoppedError);
});

test("conversation tail preserves Slack delivery order", async () => {
  const events = [];
  let releaseDelivery;
  const runner = createConversationRunner({
    sessionStore: { get: () => null, set: async () => undefined },
    runTurn: async ({ prompt }) => {
      events.push(`run:${prompt}`);
      return { text: prompt, sessionId: `ses_${prompt}` };
    },
  });
  const first = runner.enqueue("A", {
    prompt: "one",
    deliver: async () => {
      events.push("deliver:one");
      await new Promise((resolve) => releaseDelivery = resolve);
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["run:one", "deliver:one"]);
  const second = runner.enqueue("A", { prompt: "two", deliver: async () => events.push("deliver:two") });
  releaseDelivery();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["run:one", "deliver:one", "run:two", "deliver:two"]);
});

test("replacement stops remaining delivery work", async () => {
  let releaseDelivery;
  const events = [];
  const runner = createConversationRunner({
    sessionStore: { get: () => null, set: async () => undefined },
    runTurn: async ({ prompt }) => ({ text: prompt, sessionId: "ses_1" }),
  });
  const first = runner.enqueue("A", {
    prompt: "one",
    deliver: async (_, signal) => {
      events.push("first chunk");
      await new Promise((resolve) => releaseDelivery = resolve);
      if (!signal.aborted) events.push("second chunk");
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const second = runner.enqueue("A", { prompt: "two" });
  releaseDelivery();

  assert.equal((await first).superseded, true);
  await second;
  assert.deepEqual(events, ["first chunk"]);
});

test("Slack composition subscribes mentions, restores sessions, and ignores unsupported traffic", async () => {
  const handlers = {};
  const restored = [];
  const posts = [];
  const reactions = [];
  const chat = {
    onNewMention(handler) { handlers.mention = handler; },
    onSubscribedMessage(handler) { handlers.subscribed = handler; },
    async initialize() { restored.push("initialized"); },
    thread(id) { return { subscribe: async () => restored.push(id) }; },
    async shutdown() { restored.push("shutdown"); },
  };
  const calls = [];
  const executor = {
    runTurn: async ({ prompt, sessionId, contextEnvironment, attachments }) => {
      calls.push({ prompt, sessionId, contextEnvironment, attachments });
      if (prompt === "secret failure") throw new Error("bad xoxb-secret and xapp-secret");
      if (prompt === "broken attachment") throw new Error("Could not read one of the attached files. Please try uploading it again.");
      const text = prompt === "long"
        ? "x".repeat(7001)
        : prompt === "markdown"
          ? "Try **[Inventing on Principle](<https://example.com>)**."
          : `${prompt}:${sessionId ?? "new"}`;
      return { text, sessionId: sessionId ?? "ses_1" };
    },
    stopAll() { restored.push("stopped"); },
  };
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-restart-"));
  const sessionFile = pipaPaths(home).sessions;
  const firstStore = await createSessionStore(sessionFile);
  await firstStore.set("slack:C1:1.0", "ses_old");
  const sessionStore = await createSessionStore(sessionFile);
  const app = await startPipa({
    chat,
    executor,
    sessionStore,
    checkSlackToken: async () => ({ ok: true }),
    config: { botName: "Piper", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  assert.deepEqual(restored, ["slack:C1:1.0", "initialized"]);

  const human = { id: "U3", userId: "U3", isMe: false, isBot: false };
  const restoredPosts = [];
  const restoredThread = { id: "slack:C1:1.0", channel: { isDM: false, channelVisibility: "private" }, post: async (text) => restoredPosts.push(text) };
  await handlers.subscribed(restoredThread, { text: "continue", author: human, raw: {} });
  await waitFor(() => restoredPosts.length === 1);
  assert.deepEqual(restoredPosts, [{ markdown: "continue:ses_old" }]);
  assert.equal(calls[0].sessionId, "ses_old");

  const adapter = {
    addReaction: async (_, messageId, emoji) => reactions.push(`add:${messageId}:${emoji}`),
    removeReaction: async (_, messageId, emoji) => reactions.push(`remove:${messageId}:${emoji}`),
  };
  const thread = { id: "slack:C2:2.0", adapter, channel: { isDM: false, channelVisibility: "private" }, subscribe: async () => restored.push("subscribed"), post: async (text) => posts.push(text) };
  await handlers.mention(thread, { id: "1", text: "@U1 ask <@U2> for help", author: human, raw: {} });
  await waitFor(() => posts.length === 1);
  await handlers.subscribed(thread, { id: "2", text: "<@U2> follow up", author: human, raw: {} });
  await waitFor(() => posts.length === 2);
  const attachment = { name: "notes.txt", size: 10 * 1024 * 1024, fetchData: async () => Buffer.from("notes") };
  await handlers.mention(thread, { id: "file-1", text: "@U1 summarize", attachments: [attachment], author: human, raw: {} });
  await waitFor(() => posts.length === 3);
  await handlers.subscribed(thread, { id: "file-2", text: "compare this", attachments: [attachment], author: human, raw: { subtype: "file_share" } });
  await waitFor(() => posts.length === 4);
  const beforeIgnored = calls.length;
  for (const [threadOverride, messageOverride] of [
    [{ channel: { isDM: true } }, {}],
    [{ channel: { isDM: false, channelVisibility: "external" } }, {}],
    [{}, { author: { ...human, isMe: true } }],
    [{}, { author: { ...human, isBot: true } }],
    [{}, { author: { ...human, isBot: true }, raw: { subtype: "bot_message" } }],
    [{}, { raw: { subtype: "message_changed" } }],
    [{}, { text: "  ", attachments: [attachment] }],
  ]) {
    await handlers.subscribed({ ...thread, ...threadOverride }, { text: "ignored", author: human, raw: {}, ...messageOverride });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, beforeIgnored);
  await handlers.mention(thread, {
    id: "too-large", text: "@U1 summarize", author: human,
    attachments: [{ ...attachment, size: 10 * 1024 * 1024 + 1 }, { fetchData: async () => Buffer.from("voice") }],
    raw: { files: [{ name: "notes.txt" }, { subtype: "slack_audio" }] },
  });
  await waitFor(() => posts.includes("Pipa can read files up to 10 MiB each."));
  assert.equal(calls.length, beforeIgnored);
  await handlers.subscribed(thread, { id: "missing-size", text: "no declared size", attachments: [{ ...attachment, size: undefined }], author: human, raw: { subtype: "file_share" } });
  await waitFor(() => calls.length === beforeIgnored + 1);
  await waitFor(() => posts.length === 6);
  assert.equal(calls.length, beforeIgnored + 1);
  await handlers.subscribed(thread, { id: "broken", text: "broken attachment", attachments: [attachment], author: human, raw: { subtype: "file_share" } });
  await waitFor(() => posts.length === 7);
  await handlers.subscribed(thread, { id: "3", text: "long", author: human, raw: {} });
  await waitFor(() => posts.length === 10);
  await handlers.subscribed(thread, { id: "4", text: "secret failure", author: human, raw: {} });
  await waitFor(() => posts.length === 11);
  await handlers.subscribed(thread, { id: "5", text: "markdown", author: human, raw: {} });
  await waitFor(() => posts.length === 12);
  assert.deepEqual(posts.slice(0, 2), [
    { markdown: "ask <@U2> for help:new" },
    { markdown: "<@U2> follow up:ses_1" },
  ]);
  assert.deepEqual(posts.slice(2, 4), [{ markdown: "summarize:ses_1" }, { markdown: "compare this:ses_1" }]);
  assert.equal(posts[4], "Pipa can read files up to 10 MiB each.");
  assert.deepEqual(posts[5], { markdown: "no declared size:ses_1" });
  assert.equal(posts[6], "Piper failed: Could not read one of the attached files. Please try uploading it again.");
  assert.deepEqual(posts.slice(7, 10).map((part) => part.markdown.length), [3500, 3500, 1]);
  assert.equal(posts.at(-2), "Piper failed: bad [redacted] and [redacted]");
  assert.deepEqual(posts.at(-1), { markdown: "Try **[Inventing on Principle](<https://example.com>)**." });
  assert.deepEqual(calls.find(({ prompt }) => prompt.startsWith("ask ")).contextEnvironment, {
    PIPA_MESSAGE_CHANNEL: "slack",
    PIPA_CURRENT_SLACK_CHANNEL_ID: "C2",
    PIPA_CURRENT_SLACK_THREAD_TS: "2.0",
    PIPA_CURRENT_SLACK_MESSAGE_TS: "",
    PIPA_REQUESTER_SLACK_USER_ID: "U3",
  });
  assert.deepEqual(calls.find(({ prompt }) => prompt === "summarize").attachments, [attachment]);
  assert.deepEqual(calls.find(({ prompt }) => prompt === "compare this").attachments, [attachment]);
  assert.equal(calls.find(({ prompt }) => prompt === "no declared size").attachments[0].size, undefined);
  assert.equal(restored.filter((item) => item === "subscribed").length, 3);
  assert.deepEqual([...reactions].sort(), [
    "add:1:eyes", "remove:1:eyes", "add:1:white_check_mark",
    "add:2:eyes", "remove:2:eyes", "add:2:white_check_mark",
    "add:file-1:eyes", "remove:file-1:eyes", "add:file-1:white_check_mark",
    "add:file-2:eyes", "remove:file-2:eyes", "add:file-2:white_check_mark",
    "add:missing-size:eyes", "remove:missing-size:eyes", "add:missing-size:white_check_mark",
    "add:broken:eyes", "remove:broken:eyes", "add:broken:warning",
    "add:3:eyes", "remove:3:eyes", "add:3:white_check_mark",
    "add:4:eyes", "remove:4:eyes", "add:4:warning",
    "add:5:eyes", "remove:5:eyes", "add:5:white_check_mark",
  ].sort());
  await app.shutdown();
  assert.deepEqual(restored.slice(-2), ["stopped", "shutdown"]);
});

test("Slack prompts include full and prefix rich-text link URLs", async () => {
  const handlers = {};
  const calls = [];
  const chat = {
    onNewMention(handler) { handlers.mention = handler; },
    onSubscribedMessage() {},
    async initialize() {},
    async shutdown() {},
  };
  const app = await startPipa({
    chat,
    executor: { runTurn: async ({ prompt }) => { calls.push(prompt); return { text: "ok", sessionId: "ses_1" }; }, stopAll() {} },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  const thread = {
    id: "slack:C1:1.0",
    adapter: { addReaction: async () => undefined, removeReaction: async () => undefined },
    channel: { isDM: false, channelVisibility: "private" },
    subscribe: async () => undefined,
    post: async () => undefined,
  };
  const url = "https://app.notion.com/p/lunchpaillabs/full-page-id?v=full-view-id";
  const prefixUrl = "https://example.com";

  await handlers.mention(thread, {
    id: "1",
    text: "<@U1> review app.notion.com/p/lunchpaillabs/…?v=… and https://example.com/docs",
    links: [{ url }, { url: prefixUrl }],
    author: { userId: "U1" },
    raw: {},
  });
  await waitFor(() => calls.length === 1);

  assert.equal(calls[0], `review app.notion.com/p/lunchpaillabs/…?v=… and https://example.com/docs\n\nFull links:\n${url}\n${prefixUrl}`);
  await app.shutdown();
});

test("Slack posts short text and artifacts once", async () => {
  const files = [
    { filename: "report.csv", data: Buffer.from("a,b\n1,2\n") },
    { filename: "brief.pdf", data: Buffer.from([0x25, 0x50, 0x44, 0x46]) },
  ];
  const { app, mention, posts, reactions } = await deliveryApp({ text: "Executive summary.", files });
  await mention();
  await waitFor(() => posts.length === 1);
  assert.deepEqual(posts, [{ markdown: "Executive summary.", files }]);
  assert.deepEqual(reactions, ["add:eyes", "remove:eyes", "add:white_check_mark"]);
  await app.shutdown();

  const inline = await deliveryApp({ text: "Short answer.", files: [] });
  await inline.mention();
  await waitFor(() => inline.posts.length === 1);
  assert.deepEqual(inline.posts, [{ markdown: "Short answer." }]);
  await inline.app.shutdown();

  const empty = await deliveryApp({ text: "", files: [] });
  await empty.mention();
  await waitFor(() => empty.reactions.includes("add:white_check_mark"));
  assert.deepEqual(empty.posts, []);
  await empty.app.shutdown();
});

test("failed artifact post retries declaration-free text once without files", async () => {
  const files = [{ filename: "image.png", data: Buffer.from([1, 2, 3]) }];
  const delivery = await deliveryApp({ text: "Summary.", files }, { failFiles: true });
  await delivery.mention();
  await waitFor(() => delivery.posts.length === 2);
  assert.deepEqual(delivery.posts, [
    { markdown: "Summary.", files },
    { markdown: "Summary." },
  ]);
  assert.deepEqual(delivery.reactions, ["add:eyes", "remove:eyes", "add:white_check_mark"]);
  await delivery.app.shutdown();
});

test("a followed Slack thread transcribes native voice notes and can add spoken replies without risking text", async (t) => {
  const posts = [];
  const turns = [];
  const heard = [];
  const confirmations = [];
  const audio = Buffer.from("audio fixture");
  const config = { botName: "Chopper", workingDirectory: "/work", allowedSlackChannelIds: ["C1", "C2"], allowedSlackUserIds: ["U1"] };
  const transcriptionStarted = Promise.withResolvers();
  const resumeTranscription = Promise.withResolvers();
  const author = { userId: "U1" };
  let reply, command;
  let synthesized = 0;
  let revoke = false;
  let completed = 0;
  const app = await startPipa({
    chat: {
      onSlashCommand(_commands, handler) { command = handler; },
      onNewMention() {},
      onSubscribedMessage(handler) { reply = handler; },
      async initialize() {},
      async shutdown() {},
    },
    executor: {
      async runTurn(input) {
        turns.push(input);
        return { text: `Reply ${turns.length}`, sessionId: "ses_voice" };
      },
      stopAll() {},
    },
    transcribeVoice: async (data) => {
      heard.push(data);
      if (!data.length) throw new Error("private transcriber diagnostics");
      if (data.equals(Buffer.from("revocation"))) {
        transcriptionStarted.resolve();
        await resumeTranscription.promise;
      }
      return "Synthetic note.";
    },
    synthesizeVoice: async () => {
      if (++synthesized === 2) throw new Error("private synthesizer diagnostics");
      return audio;
    },
    config,
    loadCurrentConfig: async () => revoke ? { ...config, allowedSlackUserIds: ["U2"] } : config,
    checkSlackToken: async () => ({ ok: true }),
  });
  t.after(() => app.shutdown());
  const channel = { id: "slack:C1", async postEphemeral(_user, text) {
    confirmations.push(text);
    return { id: "3.0", raw: { ok: true } };
  } };
  const voice = (text = "", data = audio) => ({
    id: "2.0", text, author, attachments: [{ mimeType: "video/mp4", size: data.length, fetchData: async () => data }],
    raw: { ts: "2.0", thread_ts: "1.0", subtype: "file_share", files: [{ subtype: "slack_audio" }] },
  });
  const thread = { id: "slack:C1:1.0", adapter: { async addReaction() {}, async removeReaction() { completed++; } },
    post: async (value) => { posts.push(value); return { id: "3.0" }; } };
  const set = (text, user = author) => command({ command: "/chopper", text, user, channel });

  reply(thread, voice());
  await waitFor(() => posts.length === 1);
  assert.equal(turns[0].prompt, "Voice note transcript:\nSynthetic note.");
  assert.deepEqual(turns[0].attachments, []);
  assert.equal(synthesized, 0);

  await set("voice", { userId: "U2" });
  assert.match(confirmations.at(-1), /can't change/u);
  await set("voice on");
  assert.match(confirmations.at(-1), /\/chopper voice for spoken replies.*reply text to Microsoft/u);
  await command({ command: "/pipa", text: "voice", user: author, channel });
  assert.match(confirmations.at(-1), /\/chopper voice for spoken replies/u);
  await set("voice");
  assert.match(confirmations.at(-1), /are on/u);
  const largeAudio = Buffer.alloc(10 * 1024 * 1024 + 1);
  const mixed = voice("Caption", largeAudio);
  const document = { mimeType: "text/plain", fetchData: async () => Buffer.from("document") };
  mixed.attachments.unshift(document);
  mixed.raw.files.unshift({ name: "document.txt" });
  reply(thread, mixed);
  await waitFor(() => posts.length >= 2);
  assert.deepEqual(posts[1], { markdown: "Reply 2" });
  await waitFor(() => posts.length === 3);
  assert.equal(heard[1], largeAudio);
  assert.equal(turns[1].prompt, "Caption\n\nVoice note transcript:\nSynthetic note.");
  assert.deepEqual(turns[1].attachments, [document]);
  assert.deepEqual(posts.slice(1), [{ markdown: "Reply 2" }, { markdown: "", files: [{ filename: "voice-reply.mp3", data: audio }] }]);

  reply({ ...thread, id: "slack:C2:1.0" }, voice());
  await waitFor(() => posts.length === 4);
  reply(thread, { id: "4.0", author, text: "Typed", raw: {} });
  await waitFor(() => posts.length === 5);
  assert.equal(synthesized, 1);

  reply(thread, voice());
  await waitFor(() => synthesized === 2);
  assert.deepEqual(posts.at(-1), { markdown: "Reply 5" });
  await set("voice off");
  assert.match(confirmations.at(-1), /\/chopper voice for spoken replies/u);
  await set("voice");
  assert.match(confirmations.at(-1), /are off/u);
  reply(thread, voice());
  await waitFor(() => posts.length === 7);
  assert.equal(synthesized, 2);

  reply(thread, voice("", Buffer.alloc(0)));
  await waitFor(() => posts.length === 8);
  assert.match(posts.at(-1), /couldn't transcribe/u);
  assert.equal(turns.length, 6);
  assert.equal(heard.length, 6);
  await set("voice");
  assert.match(confirmations.at(-1), /are on/u);
  await set("voice");
  assert.match(confirmations.at(-1), /are off/u);

  const ordinary = voice();
  ordinary.raw.files = [{ name: "audio_message.mp4" }];
  reply(thread, ordinary);
  reply(thread, voice("", Buffer.from("revocation")));
  await transcriptionStarted.promise;
  revoke = true;
  resumeTranscription.resolve();
  await waitFor(() => completed === 8);
  assert.equal(heard.length, 7);
  assert.equal(turns.length, 6);
  assert.equal(posts.length, 8);
});

test("v2 posts one spoken reply per voice callback when enabled and keeps typed replies as text", async (t) => {
  const turns = [];
  const posts = [];
  const confirmations = [];
  const audio = Buffer.from("audio fixture");
  const user = { userId: "U1" };
  const accepted = { id: "3.0", raw: { ok: true } };
  const disclosureStarted = Promise.withResolvers();
  const disclosure = Promise.withResolvers();
  const synthesisStarted = Promise.withResolvers();
  const synthesis = Promise.withResolvers();
  const authorizationStarted = Promise.withResolvers();
  const authorization = Promise.withResolvers();
  const spoken = [];
  const config = { botName: "Chopper", workingDirectory: "/work" };
  let revoke = false;
  let holdAuthorization = false;
  let acceptDisclosure = async () => undefined;
  const channel = { id: "slack:C1", async postEphemeral(recipient, text, options) {
    assert.equal(recipient, user);
    assert.deepEqual(options, { fallbackToDM: false });
    confirmations.push(text);
    if (/reply text to Microsoft/u.test(text)) return acceptDisclosure();
    return accepted;
  } };
  let reply, command;
  const app = await startPipa({
    chat: {
      onSlashCommand(_commands, handler) { command = handler; },
      onNewMention() {},
      onSubscribedMessage(handler) { reply = handler; },
      async initialize() {},
      async shutdown() {},
    },
    config,
    loadCurrentConfig: async () => {
      if (holdAuthorization) {
        holdAuthorization = false;
        authorizationStarted.resolve();
        await authorization.promise;
      }
      return revoke ? { ...config, allowedSlackUserIds: ["U2"] } : config;
    },
    checkSlackToken: async () => ({ ok: true }),
    executor: {
      capabilities: { backgroundResponses: true },
      async runTurn(input) {
        turns.push(input);
        return { sessionId: "ses_voice", pending: true };
      },
      stopAll() {},
    },
    transcribeVoice: async () => "Synthetic note.",
    synthesizeVoice: async (text) => {
      assert.deepEqual(posts.at(-1), { markdown: text });
      spoken.push(text);
      if (text === "Disable during synthesis") {
        synthesisStarted.resolve();
        await synthesis.promise;
      }
      return audio;
    },
  });
  t.after(() => app.shutdown());
  const thread = { id: "slack:C1:1.0", adapter: { async addReaction() {}, async removeReaction() {} },
    post: async (value) => {
      posts.push(value);
      if (value.markdown === "Disable during authorization") holdAuthorization = true;
      return { id: "3.0" };
    } };
  const signal = new AbortController().signal;
  async function send(text, voice = false) {
    const next = turns.length + 1;
    const ts = `${next + 1}.0`;
    reply(thread, { id: ts, text, author: user,
      attachments: voice ? [{ fetchData: async () => audio }] : [],
      raw: { ts, thread_ts: "1.0", ...(voice ? { subtype: "file_share", files: [{ subtype: "slack_audio" }] } : {}) } });
    await waitFor(() => turns.length === next);
    return turns.at(-1);
  }

  const toggle = (adapter) => command({ command: "/chopper", text: "voice", channel, user, adapter });
  await toggle({ getChannelVisibility(id) { assert.equal(id, channel.id); return "external"; } });
  assert.match(confirmations.at(-1), /can't change voice replies/u);
  const off = await send("", true);
  assert.equal(off.prompt, "Voice note transcript:\nSynthetic note.");
  await off.onResponse({ text: "Voice off" }, signal);
  await toggle();
  const failed = await send("", true);
  await failed.onResponse({ text: "Disclosure not accepted" }, signal);
  assert.deepEqual(spoken, []);
  acceptDisclosure = async () => { throw new Error("Slack rejected the disclosure"); };
  await toggle();
  const rejected = await send("", true);
  await rejected.onResponse({ text: "Disclosure rejected" }, signal);
  assert.deepEqual(spoken, []);
  acceptDisclosure = async () => {
    disclosureStarted.resolve();
    return disclosure.promise;
  };
  const enabling = toggle();
  await disclosureStarted.promise;
  assert.match(confirmations.at(-1), /on in this channel.*reply text to Microsoft/u);
  const inFlight = await send("", true);
  await inFlight.onResponse({ text: "Disclosure pending" }, signal);
  const noticeCount = confirmations.length;
  await toggle();
  assert.ok(confirmations.slice(noticeCount).every((text) => !/reply text to Microsoft/u.test(text)));
  revoke = true;
  disclosure.resolve(accepted);
  await enabling;
  revoke = false;
  const revoked = await send("", true);
  await revoked.onResponse({ text: "Authorization revoked during disclosure" }, signal);
  assert.deepEqual(spoken, []);

  acceptDisclosure = async () => accepted;
  await toggle();
  const on = await send("", true);
  await on.onResponse({ text: "Voice on" }, signal);
  await on.onResponse({ text: "Later update" }, signal);
  const typed = await send("Typed");
  await typed.onResponse({ text: "Typed reply" }, signal);
  const disabling = await send("", true);
  const delivering = disabling.onResponse({ text: "Disable during synthesis" }, signal);
  await synthesisStarted.promise;
  await toggle();
  assert.equal(confirmations.at(-1), "Voice replies are off in this channel.");
  synthesis.resolve();
  await delivering;
  await toggle();
  const authorizing = await send("", true);
  const checked = authorizing.onResponse({ text: "Disable during authorization" }, signal);
  await authorizationStarted.promise;
  await toggle();
  authorization.resolve();
  await checked;
  const disabled = await send("", true);
  await disabled.onResponse({ text: "Voice off again" }, signal);
  assert.deepEqual(posts, [
    { markdown: "Voice off" },
    { markdown: "Disclosure not accepted" },
    { markdown: "Disclosure rejected" },
    { markdown: "Disclosure pending" },
    { markdown: "Authorization revoked during disclosure" },
    { markdown: "Voice on" },
    { markdown: "", files: [{ filename: "voice-reply.mp3", data: audio }] },
    { markdown: "Later update" },
    { markdown: "Typed reply" },
    { markdown: "Disable during synthesis" },
    { markdown: "Disable during authorization" },
    { markdown: "Voice off again" },
  ]);
  assert.deepEqual(spoken, ["Voice on", "Disable during synthesis"]);
});

test("interrupted Slack messages lose their eyes without a stale success reaction", async () => {
  const handlers = {};
  const reactions = [];
  const posts = [];
  let firstStarted = false;
  let secondStarted = false;
  let finishSecond;
  const app = await startPipa({
    chat: {
      onNewMention(handler) { handlers.mention = handler; },
      onSubscribedMessage(handler) { handlers.subscribed = handler; },
      async initialize() {},
      async shutdown() {},
    },
    executor: {
      async runTurn({ prompt, signal, onSession }) {
        await onSession("ses_1");
        if (prompt === "first") {
          firstStarted = true;
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        secondStarted = true;
        await new Promise((resolve) => finishSecond = resolve);
        return { text: "second complete", sessionId: "ses_1" };
      },
      async abortTurn() {},
      stopAll() {},
    },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  const thread = {
    id: "slack:C1:1.0",
    adapter: {
      addReaction: async (_, messageId, emoji) => reactions.push(`add:${messageId}:${emoji}`),
      removeReaction: async (_, messageId, emoji) => reactions.push(`remove:${messageId}:${emoji}`),
    },
    channel: { isDM: false, channelVisibility: "private" },
    subscribe: async () => undefined,
    post: async (payload) => posts.push(payload),
  };
  const author = { userId: "U1" };

  await handlers.mention(thread, { id: "1", text: "@U1 first", author, raw: {} });
  await waitFor(() => firstStarted);
  await handlers.subscribed(thread, { id: "2", text: "second", author, raw: {} });
  await waitFor(() => secondStarted);
  assert.deepEqual(reactions, ["add:1:eyes", "add:2:eyes"]);

  finishSecond();
  await waitFor(() => reactions.includes("add:2:white_check_mark"));
  assert.deepEqual(reactions, [
    "add:1:eyes", "add:2:eyes",
    "remove:1:eyes",
    "remove:2:eyes", "add:2:white_check_mark",
  ]);
  assert.deepEqual(posts, [{ markdown: "second complete" }]);
  await app.shutdown();
});

test("inline fallback prefers paragraphs and lines and preserves fenced code across chunks", async () => {
  const paragraph = "ordinary words ".repeat(240).trim();
  const codeLine = `const value = "${"x".repeat(3400)}";`;
  const text = `${paragraph}\n\n\`\`\`js\n${codeLine}\nconsole.log(value);\n\`\`\`\n\n   ~~~js\n${"y".repeat(3490)}\n   ~~~\n\nFinal paragraph.`;
  const delivery = await deliveryApp({ text, files: [] });
  await delivery.mention();
  await waitFor(() => delivery.posts.length > 1);
  const chunks = delivery.posts.map((post) => post.markdown);
  assert.ok(chunks.every((chunk) => chunk.length <= 3500));
  assert.equal(chunks.join(" ").split("```js")[0].replace(/\s+/gu, " ").trim(), paragraph);
  for (const chunk of chunks) assert.equal((chunk.match(/^ {0,3}(?:```|~~~)/gmu) ?? []).length % 2, 0, `unbalanced fence: ${chunk}`);
  assert.match(chunks.join("\n"), /Final paragraph\./u);
  await delivery.app.shutdown();
});

async function deliveryApp(result, { failFiles = false, slackAuth = { ok: true }, warn, startTyping = async () => undefined, failReactions = false } = {}) {
  const handlers = {};
  const posts = [];
  const reactions = [];
  const chat = {
    onNewMention(handler) { handlers.mention = handler; },
    onSubscribedMessage(handler) { handlers.reply = handler; },
    async initialize() {},
    async shutdown() {},
  };
  const app = await startPipa({
    chat,
    executor: { runTurn: async () => { if (result instanceof Error) throw result; return { ...result, sessionId: "ses_1" }; }, stopAll() {} },
    checkSlackToken: async () => slackAuth,
    slackFetch: async () => Response.json({ ok: true, messages: [] }),
    warn,
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  const thread = {
    id: "slack:C1:1.0",
    adapter: {
      addReaction: async (_, __, emoji) => { if (failReactions) throw new Error("missing_scope"); reactions.push(`add:${emoji}`); },
      removeReaction: async (_, __, emoji) => reactions.push(`remove:${emoji}`),
    },
    channel: { isDM: false, channelVisibility: "private" },
    subscribe: async () => undefined,
    startTyping,
    post: async (payload) => {
      posts.push(payload);
      if (failFiles && payload.files) throw new Error("adapter rejected files");
    },
  };
  return {
    app,
    posts,
    reactions,
    mention: () => handlers.mention(thread, { id: "1", text: "@Pipa work", author: { userId: "U1" }, raw: {} }),
    reply: () => handlers.reply(thread, { id: "2", text: "follow up", author: { userId: "U1" }, raw: { ts: "2.0", thread_ts: "1.0" } }),
  };
}

test("cancels an active Slack turn without posting another shutdown notice", async () => {
  const handlers = {};
  const posts = [];
  const reactions = [];
  let rejectTurn;
  const app = await startPipa({
    chat: {
      onNewMention(handler) { handlers.mention = handler; },
      onSubscribedMessage() {},
      async initialize() {},
      async shutdown() {},
    },
    executor: {
      runTurn: async () => new Promise((_, reject) => rejectTurn = reject),
      stopAll(reason) { rejectTurn?.(reason); },
    },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Piper", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  const thread = {
    id: "slack:C1:1.0",
    adapter: {
      addReaction: async (_, __, emoji) => reactions.push(`add:${emoji}`),
      removeReaction: async (_, __, emoji) => reactions.push(`remove:${emoji}`),
    },
    channel: { isDM: false, channelVisibility: "private" },
    subscribe: async () => undefined,
    post: async (text) => posts.push(text),
  };

  await handlers.mention(thread, { id: "1", text: "@U1 keep working", author: { userId: "U1" }, raw: {} });
  await waitFor(() => rejectTurn);
  app.stop();
  await app.shutdown();

  assert.deepEqual(posts, []);
  assert.deepEqual(reactions, ["add:eyes", "remove:eyes"]);
});

test("acknowledges the exact restart request before shutdown and resumes the thread", async (t) => {
  const firstHandlers = {};
  const posts = [];
  const initialReactions = [];
  const requestTs = "2.000001";
  const destination = { channelId: "C1", threadTs: "1.0", messageTs: requestTs };
  const sessions = new Map();
  const sessionStore = {
    keys: () => [...sessions.keys()],
    get: (key) => sessions.get(key) ?? null,
    set: async (key, value) => sessions.set(key, value),
  };
  const thread = {
    id: "slack:C1:1.0",
    adapter: {
      addReaction: async (...args) => initialReactions.push(["add", ...args]),
      async removeReaction(...args) {
        initialReactions.push(["remove", ...args]);
        if (args[1] === requestTs) throw new Error("no_reaction");
      },
    },
    channel: { isDM: false, channelVisibility: "private" },
    subscribe: async () => undefined,
    post: async (text) => posts.push(text),
  };
  const firstApp = await startPipa({
    chat: {
      onNewMention(handler) { firstHandlers.mention = handler; },
      onSubscribedMessage() {},
      thread: () => thread,
      async initialize() {},
      async shutdown() {},
    },
    executor: {
      runTurn: async ({ onSession }) => {
        await onSession("ses_restart");
        return { pending: true, sessionId: "ses_restart" };
      },
      stopAll() {},
    },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore,
    config: { botName: "Chopper", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work", allowedSlackChannelIds: ["C1"] },
  });
  t.after(() => firstApp.shutdown());

  await firstHandlers.mention(thread, { id: requestTs, text: "@U1 restart", author: { userId: "U1" }, raw: {} });
  await waitFor(() => sessions.has(thread.id));
  await firstApp.acknowledgeRestart({ channelId: "C1", threadTs: "1.0" });
  await firstApp.acknowledgeRestart({ ...destination, messageTs: "1.0" });
  assert.deepEqual(initialReactions, [["add", thread.id, requestTs, "eyes"]]);
  await firstApp.acknowledgeRestart(destination);
  await firstApp.acknowledgeRestart(destination);
  firstApp.stop(new PipaRestartingError());
  await firstApp.shutdown();
  assert.deepEqual(initialReactions, [
    ["add", thread.id, requestTs, "eyes"],
    ["remove", thread.id, requestTs, "eyes"],
    ["add", thread.id, requestTs, "white_check_mark"],
  ]);

  const replacementHandlers = {};
  const restored = [];
  const resumed = [];
  const replacement = await startPipa({
    chat: {
      onNewMention() {},
      onSubscribedMessage(handler) { replacementHandlers.subscribed = handler; },
      thread: (id) => ({ ...thread, id, subscribe: async () => restored.push(id) }),
      async initialize() {},
      async shutdown() {},
    },
    executor: {
      async runTurn({ sessionId }) {
        resumed.push(sessionId);
        return { text: "Feeling good.", sessionId };
      },
      stopAll() {},
    },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore,
    config: { botName: "Chopper", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work", allowedSlackChannelIds: ["C1"] },
  });
  t.after(() => replacement.shutdown());
  const reactionsBeforeReady = initialReactions.length;
  await replacement.postRestartReady({ channelId: "C1", threadTs: "1.0" });
  await assert.rejects(replacement.postRestartReady({ ...destination, channelId: "C2" }), /not allowed/u);
  assert.equal(initialReactions.length, reactionsBeforeReady);
  await replacementHandlers.subscribed(thread, { id: "2", text: "how are ya feeling", author: { userId: "U1" }, raw: {} });
  await waitFor(() => posts.length === 2);

  assert.deepEqual(restored, [thread.id]);
  assert.deepEqual(resumed, ["ses_restart"]);
  assert.deepEqual(posts, ["Chopper restarted and is ready.", { markdown: "Feeling good." }]);
});

test("ignores mentions from unauthorized users or channels", async () => {
  const handlers = {};
  const posts = [];
  const chat = {
    onNewMention(handler) { handlers.mention = handler; },
    onSubscribedMessage(handler) { handlers.subscribed = handler; },
    async initialize() {},
    async shutdown() {},
  };
  const calls = [];
  const executor = {
    runTurn: async ({ prompt }) => { calls.push(prompt); return { text: prompt, sessionId: "ses_1" }; },
    stopAll() {},
  };
  const config = {
    botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work",
    allowedSlackChannelIds: ["C1"], allowedSlackUserIds: ["U1"],
  };
  const app = await startPipa({
    chat, executor,
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config,
  });

  const human = { id: "U1", userId: "U1", isMe: false, isBot: false };
  const stranger = { id: "U2", userId: "U2", isMe: false, isBot: false };
  const thread = (id) => ({ id, channel: { isDM: false, channelVisibility: "private" }, subscribe: async () => undefined, adapter: { addReaction: async () => undefined, removeReaction: async () => undefined }, post: async (text) => posts.push(text) });

  await handlers.mention(thread("slack:C1:1"), { id: "1", text: "@U1 hi", author: human, raw: {} });
  await handlers.mention(thread("slack:C2:2"), { id: "2", text: "@U1 hi", author: human, raw: {} });
  await handlers.mention(thread("slack:C1:3"), { id: "3", text: "@U1 hi", author: stranger, raw: {} });
  await handlers.mention(thread("slack:C2:4"), { id: "4", text: "@U1 hi", author: stranger, raw: {} });

  await waitFor(() => posts.length === 1);
  assert.deepEqual(calls, ["hi"]);
  assert.deepEqual(posts, [{ markdown: "hi" }]);
  await app.shutdown();
});

for (const allowedSlackUserIds of [["U1"], []]) test(`handles only allowed Slack bots with user allowlist ${JSON.stringify(allowedSlackUserIds)}`, async (t) => {
  const handlers = {};
  const posts = [];
  const chat = {
    onNewMention(handler) { handlers.mention = handler; },
    onSubscribedMessage(handler) { handlers.subscribed = handler; },
    async initialize() {},
    async shutdown() {},
  };
  const calls = [];
  const executor = {
    runTurn: async ({ prompt }) => { calls.push(prompt); return { text: prompt, sessionId: "ses_1" }; },
    stopAll() {},
  };
  const config = {
    botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work",
    allowedSlackChannelIds: ["C1"], allowedSlackUserIds, allowedSlackBotIds: ["B1"],
  };
  const app = await startPipa({
    chat, executor,
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config,
  });
  t.after(() => app.shutdown());

  const adapter = createSlackAdapter({ mode: "socket", appToken: "xapp-test", botToken: "xoxb-test", botUserId: "UPIPA" });
  const message = (ts, text, extra = {}) => adapter.parseMessage({
    type: "message", channel: "C1", ts, text, subtype: "bot_message", bot_id: "B1", ...extra,
  });
  const thread = (id) => ({ id, channel: { isDM: false, channelVisibility: "private" }, subscribe: async () => undefined, adapter: { addReaction: async () => undefined, removeReaction: async () => undefined }, post: async (text) => posts.push(text) });

  const appBotMention = message("2", "<@UPIPA> triage this", { user: "UAPPBOT" });
  assert.equal(appBotMention.author.userId, "UAPPBOT");
  await handlers.subscribed(thread("slack:C1:1"), message("1", "alert fired"));
  await handlers.mention(thread("slack:C1:2"), appBotMention);
  await handlers.subscribed(thread("slack:C1:3"), message("3", "not for you", { bot_id: "B2", user: "U1" }));
  await handlers.subscribed(thread("slack:C2:4"), message("4", "wrong channel"));
  await handlers.subscribed(thread("slack:C1:5"), message("5", "edited", { subtype: "message_changed" }));
  await handlers.mention(thread("slack:C1:6"), message("6", "<@UPIPA> self", { user: "UPIPA" }));
  await handlers.subscribed({ ...thread("slack:C1:7"), channel: { isDM: true } }, message("7", "direct message"));
  await handlers.subscribed({ ...thread("slack:C1:8"), channel: { channelVisibility: "external" } }, message("8", "external channel"));

  await waitFor(() => posts.length === 2);
  assert.deepEqual(calls, ["alert fired", "triage this"]);
  assert.deepEqual(posts, [{ markdown: "alert fired" }, { markdown: "triage this" }]);
});

for (const phase of ["auth", "socket"]) test(`Socket startup cancellation during ${phase} prevents late connections and intake`, { timeout: 1_000 }, async (t) => {
  const adapter = createPipaSlackAdapter({ mode: "socket", appToken: "xapp-test", botToken: "xoxb-test" });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  let socket = adapter.socketClient;
  // Stub only this adapter's newly allocated client, before the SDK starts it.
  Object.defineProperty(adapter, "socketClient", {
    get: () => socket,
    set(value) {
      socket = value;
      if (!value) return;
      events.push("created");
      value.start = async () => {
        if (phase === "socket") { entered.resolve(); await release.promise; }
      };
      value.disconnect = async () => { events.push("disconnected"); };
    },
  });
  adapter._client.auth.test = async () => {
    if (phase === "auth") { entered.resolve(); await release.promise; }
    return { user_id: "UPIPA" };
  };
  const chat = new Chat({ adapters: { slack: adapter }, state: createMemoryState(), logger: "silent" });
  const controller = new AbortController();
  const reason = new Error("cancel pending Slack startup");
  const starting = startPipa({
    chat, signal: controller.signal,
    checkSlackToken: async () => ({ ok: true }),
    executor: { stopAll() {} },
    sessionStore: { keys: () => [] },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  const rejected = assert.rejects(starting, (error) => error === reason);
  t.after(async () => { release.resolve(); await rejected; await chat.shutdown(); });
  await entered.promise;
  const initialization = chat.initialize();
  controller.abort(reason);
  await rejected;
  assert.deepEqual(events, phase === "auth" ? [] : ["created", "disconnected"]);
  release.resolve();
  await initialization;
  await adapter.routeSocketEvent({ get type() { assert.fail("late intake after cancellation"); } }, "interactive", async () => assert.fail("late acknowledgment"));
  await chat.shutdown();
  assert.deepEqual(events, phase === "auth" ? [] : ["created", "disconnected"]);
  assert.equal(adapter.socketClient, null);
});

test("Socket shutdown drains a modal-close acknowledgment before disconnecting", async (t) => {
  const adapter = createPipaSlackAdapter({ mode: "socket", appToken: "xapp-test", botToken: "xoxb-test", botUserId: "UPIPA" });
  const socket = new SocketModeClient({ appToken: "xapp-test", logLevel: "error" });
  const events = [];
  socket.websocket = { isActive: () => true, send: (_data, callback) => { events.push("ack"); callback(); } };
  socket.disconnect = async () => { events.push("disconnect"); socket.websocket = undefined; };
  adapter.socketClient = socket;
  const chat = new Chat({ adapters: { slack: adapter }, state: createMemoryState(), logger: "silent" });
  adapter.chat = chat;
  const release = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const routing = adapter.routeSocketEvent({ type: "view_closed", user: { id: "U1" }, view: { id: "V1", callback_id: "pipa_model" } }, "interactive", async () => {
    entered.resolve();
    await release.promise;
    await socket.send("close-envelope");
  });
  void routing.catch(() => undefined);
  await entered.promise;
  const closing = adapter.disconnect();
  t.after(async () => { release.resolve(); await Promise.allSettled([routing, closing]); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [], "disconnect must wait for the accepted envelope acknowledgment");
  release.resolve();
  await Promise.all([routing, closing]);
  assert.deepEqual(events, ["ack", "disconnect"]);
});

test("Socket shutdown bounds the drain and observes late and normal acknowledgment failures", async () => {
  const adapter = createPipaSlackAdapter({ mode: "socket", appToken: "xapp-test", botToken: "xoxb-test", botUserId: "UPIPA" }, 5);
  const errors = [];
  adapter.logger.error = (message) => errors.push(message);
  const release = Promise.withResolvers();
  let disconnected = false;
  adapter.socketClient = { removeAllListeners() {}, disconnect: async () => { disconnected = true; } };
  const failure = new Error("private xapp-test payload");
  failure.code = "slack_socket_mode_no_reply_received_error";
  await assert.doesNotReject(adapter.routeSocketEvent({}, "events_api", async () => { throw failure; }));
  const late = adapter.routeSocketEvent({}, "events_api", async () => { await release.promise; throw failure; });
  await adapter.disconnect();
  assert.equal(disconnected, true, "a stuck acknowledgment cannot prevent transport cleanup");
  release.resolve();
  await assert.doesNotReject(late);
  assert.deepEqual(errors, ["Pipa Slack Socket Mode event failed.", "Pipa Slack acknowledgment drain timed out.", "Pipa Slack Socket Mode event failed."]);
});

test("Socket drain stops ingress before accepting a late modal-close envelope", async () => {
  const adapter = createPipaSlackAdapter({ mode: "socket", appToken: "xapp-test", botToken: "xoxb-test", botUserId: "UPIPA" });
  const socket = new SocketModeClient({ appToken: "xapp-test", logLevel: "error" });
  const release = Promise.withResolvers();
  socket.disconnect = async () => undefined;
  adapter.socketClient = socket;
  socket.on("slack_event", ({ body, type, ack }) => adapter.routeSocketEvent(body, type, ack));
  const routing = adapter.routeSocketEvent({}, "unknown", () => release.promise);
  const closing = adapter.disconnect();
  let acknowledgments = 0;
  // A throwing body getter proves the original router never inspects this event.
  const body = { get type() { assert.fail("new work must not be dispatched during drain"); } };
  socket.emit("slack_event", { body, type: "interactive", ack: async () => { acknowledgments++; } });
  assert.equal(socket.listenerCount("slack_event"), 0);
  await adapter.routeSocketEvent(body, "interactive", async () => { acknowledgments++; });
  assert.equal(acknowledgments, 0, "closing connections must not accept new envelopes");
  release.resolve();
  await Promise.all([routing, closing]);
});

test("Slack posts the native card and Markdown fallback in the authorized thread", async (t) => {
  const adapter = createPipaSlackAdapter({ signingSecret: "test", botToken: "xoxb-test", botUserId: "UPIPA", userName: "Pipa" });
  const posts = [];
  let rejectBlocks = false;
  adapter._client.chat.postMessage = async (payload) => {
    if (rejectBlocks && payload.blocks) throw Object.assign(new Error("invalid_blocks"), { code: "slack_webapi_platform_error", data: { error: "invalid_blocks" } });
    posts.push(payload);
    return { ok: true, ts: "9.0" };
  };
  adapter._client.users.info = async () => ({ ok: true, user: { id: "U1", name: "tester" } });
  adapter._client.conversations.info = async () => ({ ok: true, channel: { id: "C1", name: "test" } });
  adapter._client.assistant.threads.setStatus = async () => ({ ok: true });
  adapter.addReaction = async () => undefined;
  adapter.removeReaction = async () => undefined;
  const chat = new Chat({ adapters: { slack: adapter }, state: createMemoryState(), concurrency: "concurrent", userName: "Pipa", logger: "silent" });
  const text = "**On track.** The next milestone is Friday.";
  const card = Card({ title: "Project pulse", children: [CardText("On track.")] });
  const output = { text, slackCard: card };
  const prompts = [];
  const app = await startPipa({ chat,
    executor: { runTurn: async ({ prompt }) => { prompts.push(prompt); return { ...output, sessionId: "ses_test" }; }, stopAll() {} },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work", allowedSlackChannelIds: ["C1"], allowedSlackUserIds: ["U1"] },
  });
  t.after(() => app.shutdown());
  const send = async (ts, user = "U1", channel = "C1") => {
    const event = { type: "app_mention", channel, user, ts, text: "<@UPIPA> Rich reply: summarize project status" };
    const message = await adapter.parseSlackMessage(event, adapter.threadIdForMessageEvent(event));
    const pending = [];
    chat.processMessage(adapter, message.threadId, message, { waitUntil: promise => pending.push(promise) });
    await Promise.all(pending);
  };
  await send("1.0", "U2");
  await send("2.0", "U1", "C2");
  assert.equal(posts.length, 0);
  await send("3.0");
  await waitFor(() => posts.length === 1);
  assert.deepEqual(prompts, ["Rich reply: summarize project status"]);
  assert.equal(posts[0].channel, "C1");
  assert.equal(posts[0].thread_ts, "3.0");
  assert.deepEqual(posts[0].blocks.map(block => block.type), ["header", "section"]);
  assert.match(posts[0].text, /On track/u);

  rejectBlocks = true;
  await send("4.0");
  await waitFor(() => posts.length === 2);
  assert.equal(posts[1].thread_ts, "4.0");
  assert.equal(posts[1].markdown_text, text);

  const thread = chat.thread("slack:C1:5.0");
  const timeout = new Error("Slack post timed out");
  let attempts = 0;
  adapter._client.chat.postMessage = async () => { attempts++; throw timeout; };
  await assert.rejects(postResult(thread, output), error => error === timeout);
  assert.equal(attempts, 1);
});

test("Slack dispatch runs independent tasks and uses the result as the continuable thread", async (t) => {
  const adapter = createPipaSlackAdapter({ signingSecret: "test", botToken: "xoxb-test", botUserId: "UPIPA", userName: "Pipa" });
  const posts = [];
  const uploads = [];
  const calls = [];
  const sessions = new Map();
  const finish = Promise.withResolvers();
  adapter._client.users.info = async () => ({ ok: true, user: { id: "U1", name: "tester" } });
  let destinationLookups = 0;
  adapter._client.conversations.info = async ({ channel }) => {
    if (channel === "C6") {
      destinationLookups++;
      throw new Error("missing_scope");
    }
    return { ok: true, channel: { id: channel } };
  };
  adapter._client.assistant.threads.setStatus = async () => ({ ok: true });
  adapter.addReaction = adapter.removeReaction = async () => undefined;
  adapter.uploadFiles = async (files, channel, threadTs) => {
    uploads.push({ names: files.map((file) => file.filename), channel, threadTs });
    return ["FTEST"];
  };
  adapter._client.chat.postMessage = async (payload) => {
    posts.push(payload);
    if (payload.channel === "C4") throw new Error("not in channel");
    return { ok: true, ts: `${posts.length + 100}.000001` };
  };
  const chat = new Chat({ adapters: { slack: adapter }, state: createMemoryState(), concurrency: "concurrent", userName: "Pipa", logger: "silent" });
  const app = await startPipa({ chat, checkSlackToken: async () => ({ url: "https://example.slack.com/" }),
    sessionStore: { keys: () => [], get: (key) => sessions.get(key), set: async (key, value) => { sessions.set(key, value); } },
    config: { botName: "Pipa", workingDirectory: "/work", allowedSlackChannelIds: ["C1", "C2", "C3", "C4", "C6"], allowedSlackUserIds: ["U1"] },
    executor: { stopAll: () => finish.resolve(), runTurn: async (input) => {
      calls.push(input);
      const id = input.sessionId ?? `ses_${input.contextEnvironment.PIPA_CURRENT_SLACK_CHANNEL_ID}`;
      await input.onSession(id);
      if (input.prompt === "gamma") await finish.promise;
      input.signal.throwIfAborted();
      return { sessionId: id, text: input.prompt,
        ...(input.prompt === "alpha & beta" ? { files: [{ filename: "alpha.txt", data: Buffer.from("alpha") }] } : {}) };
    } },
  });
  t.after(() => app.shutdown());
  const send = async (text, extra) => {
    const event = { type: "app_mention", channel: "C1", user: "U1", ts: "10.000001", text: `<@UPIPA> ${text}`, ...extra };
    const message = await adapter.parseSlackMessage(event, adapter.threadIdForMessageEvent(event));
    const pending = [];
    chat.processMessage(adapter, message.threadId, message, { waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
  };
  await send("What could I dispatch?", { ts: "9.000001" });
  await waitFor(() => posts.some((item) => item.thread_ts === "9.000001"));
  assert.equal(posts.some((item) => !item.thread_ts), false);
  const command = 'dispatch: ```\n[{"channel":"C2","prompt":"alpha &amp; beta"},{"channel":"C3","prompt":"gamma"},{"channel":"C4","prompt":"unpostable"},{"channel":"C5","prompt":"denied"},{"channel":"C6","prompt":"no metadata scope"}]\n```';
  const submitted = Promise.all([send(command), send(command)]);
  await waitFor(() => posts.some((item) => item.channel === "C6" && item.markdown_text === "no metadata scope"));
  await waitFor(() => posts.some((item) => item.channel === "C2" && item.markdown_text === "alpha & beta"));
  assert.equal(posts.some((item) => item.channel === "C3"), false);
  finish.resolve();
  await submitted;
  await waitFor(() => posts.some((item) => item.thread_ts === "10.000001"));
  const threadTs = [...sessions.keys()].find((key) => key.startsWith("slack:C3:"))?.split(":").at(-1);
  assert.ok(threadTs);
  await send("continue gamma", { channel: "C3", thread_ts: threadTs, ts: "200.000001" });
  const receipt = posts.find((item) => item.thread_ts === "10.000001").text;
  assert.match(receipt, /archives\/C2\/p\d+\|Task 1>: succeeded/u);
  assert.match(receipt, /archives\/C3\/p\d+\|Task 2>: succeeded/u);
  assert.match(receipt, /Task 3:.*delivery.*Task 4:.*allowed.*Task 5>: succeeded/su);
  assert.deepEqual(calls.slice(1, 5).map((input) => input.prompt).sort(), ["alpha & beta", "gamma", "no metadata scope", "unpostable"]);
  assert.deepEqual(posts.filter((item) => !item.thread_ts).map((item) => item.channel).sort(), ["C2", "C3", "C4", "C6"]);
  assert.equal(destinationLookups, 0);
  await waitFor(() => posts.some((item) => item.channel === "C3" && item.markdown_text?.includes("continue gamma")));
  const alphaResult = [...sessions.keys()].find((key) => key.startsWith("slack:C2:"));
  assert.deepEqual(uploads, [{ names: ["alpha.txt"], channel: "C2", threadTs: alphaResult.split(":").at(-1) }]);
  assert.equal(calls.at(-1).sessionId, "ses_C3");
});

test("dispatch moves unsent controls to the bound root before files finish and keeps posted controls usable", async (t) => {
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const uploading = Promise.withResolvers();
  const uploaded = Promise.withResolvers();
  const cards = [], posts = [], updated = [], decisions = [];
  let action, aborted = 0, policyReads = 0;
  const config = { botName: "Pipa", workingDirectory: "/work", allowedSlackChannelIds: ["C1"], allowedSlackUserIds: ["U1"] };
  const signal = new AbortController();
  const app = await startPipa({
    config,
    loadCurrentConfig: async () => { policyReads++; return config; },
    chat: {
      onNewMention() {}, onSubscribedMessage() {}, onAction(handler) { action = handler; },
      async initialize() {}, async shutdown() {},
      thread(id) {
        const thread = slackInteractionThread({ id, posted: cards, updated });
        thread.post = async (value) => {
          posts.push([id, value]);
          if (value.files) { uploading.resolve(); await uploaded.promise; }
          return { id: "101.000001" };
        };
        return thread;
      },
    },
    checkSlackToken: async () => ({}),
    sessionStore: { keys: () => [], get: () => "ses_dispatch", set: async () => {} },
    executor: {
      capabilities: { backgroundResponses: true },
      stopAll() { signal.abort(); },
      abortTurn() { aborted++; },
      async runTurn(input) { await input.onSession("ses_dispatch"); started.resolve(input); return result.promise; },
    },
  });
  t.after(async () => { result.resolve({ sessionId: "ses_dispatch", text: "finished" }); uploaded.resolve(); await app.shutdown(); });
  const done = app.dispatch([{ channel: "C1", prompt: "dispatch" }]);
  const input = await started.promise;
  function permission(id) {
    return input.onInteraction({
      type: "permission", sessionId: "ses_dispatch", request: { id, action: "read" }, signal: signal.signal,
      async submit(value, authorize) { if (authorize && !await authorize()) return false; decisions.push([id, value.reply]); },
    });
  }
  const first = permission("first");
  await waitFor(() => cards.length === 1);
  const queued = permission("queued");
  void queued.catch(() => {});
  result.resolve({ sessionId: "ses_dispatch", text: "finished", files: [{ filename: "report.txt", data: Buffer.from("report") }] });
  await uploading.promise;
  const answer = (card, threadId, userId = "U1") => {
    const allow = slackAction(card, "pipa_permission_once_");
    return action({ actionId: allow.action_id, value: allow.value, threadId, user: { userId } });
  };
  assert.equal(cards[0].thread_ts, undefined);
  const root = "slack:C1:101.000001";
  const bound = permission("bound");
  void bound.catch(() => {});
  await waitFor(() => cards.length === 2);
  assert.equal(cards[1].thread_ts, "101.000001");
  await answer(cards[0], "slack:C1:1.0");
  await first;
  await new Promise(setImmediate);
  assert.equal(cards.length, 2, "the migrating card must wait for the existing bound card");
  await answer(cards[1], root);
  await bound;
  await waitFor(() => cards.length === 3);
  assert.equal(cards[2].thread_ts, "101.000001");
  await answer(cards[2], "slack:C1:3.0");
  await answer(cards[2], root, "U2");
  await input.onResponse({ text: "later" }, signal.signal);
  await input.onError(new Error("native failure"), signal.signal);
  assert.deepEqual(posts.slice(-2), [[root, { markdown: "later" }], [root, { markdown: "Pipa failed: native failure" }]]);
  config.allowedSlackChannelIds = ["C2"];
  await answer(cards[2], root);
  await input.onResponse({ text: "withdrawn" }, signal.signal);
  assert.equal(posts.length, 4);
  assert.equal(aborted, 0);
  assert.equal(updated.length, 2);
  assert.deepEqual(decisions, [["first", "once"], ["bound", "once"]]);
  config.allowedSlackChannelIds = ["C1"];
  await answer(cards[2], root);
  await queued;
  uploaded.resolve();
  assert.equal((await done)[0].status, "succeeded");
  assert.deepEqual(decisions, [["first", "once"], ["bound", "once"], ["queued", "once"]]);
  const snapshot = permission("snapshot");
  await waitFor(() => cards.length === 4);
  const before = policyReads;
  await answer(cards[3], root);
  await snapshot;
  assert.equal(policyReads - before, 3, "the action, native submission and acknowledgement each use one authorization read");
});

test("dispatch moves unsent forms and their details after a held upload", async (t) => {
  const started = Promise.withResolvers(), result = Promise.withResolvers(), release = Promise.withResolvers();
  let uploading = false;
  const cards = [], uploads = [];
  const controller = new AbortController();
  const app = await startPipa({
    config: { botName: "Pipa", workingDirectory: "/work", allowedSlackChannelIds: ["C1"] },
    chat: {
      onNewMention() {}, onSubscribedMessage() {}, async initialize() {}, async shutdown() {},
      thread(id) {
        const thread = slackInteractionThread({ id, posted: cards });
        thread.post = async (value) => {
          if (value.files) {
            uploads.push(id);
            if (id === "slack:C1:") { uploading = true; await release.promise; }
          }
          return { id: "101.000001" };
        };
        return thread;
      },
    },
    checkSlackToken: async () => ({}),
    sessionStore: { keys: () => [], get: () => null, set: async () => {} },
    executor: {
      capabilities: { backgroundResponses: true },
      stopAll() { controller.abort(); },
      async runTurn(input) { await input.onSession("ses_dispatch"); started.resolve(input); return result.promise; },
    },
  });
  t.after(async () => { result.resolve({ sessionId: "ses_dispatch", text: "finished" }); release.resolve(); await app.shutdown(); });
  const done = app.dispatch([{ channel: "C1", prompt: "dispatch" }]);
  const input = await started.promise;
  const form = input.onInteraction({
    type: "form", sessionId: "ses_dispatch", signal: controller.signal, submit: async () => {},
    request: { id: "form", title: "Details", fields: [{ key: "link", type: "external", url: `https://example.com/?state=${"x".repeat(3100)}` }] },
  });
  void form.catch(() => {});
  await waitFor(() => uploading);
  result.resolve({ sessionId: "ses_dispatch", text: "finished" });
  assert.equal((await done)[0].status, "succeeded");
  release.resolve();
  await waitFor(() => cards.length === 1);
  assert.deepEqual(uploads, ["slack:C1:", "slack:C1:101.000001"]);
  assert.equal(cards[0].thread_ts, "101.000001");
});

test("local dispatch uses the routine destination policy and reports delivery failure without rerunning", async (t) => {
  const posts = [];
  const calls = [];
  const sessions = new Map();
  const waiting = Promise.withResolvers();
  const longResult = `${"a".repeat(3400)}\n${"b".repeat(3400)}`;
  const config = { botName: "Pipa", workingDirectory: "/work", allowedSlackChannelIds: [] };
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pipa-dispatch-"));
  const paths = pipaPaths(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const app = await startPipa({
    chat: { onNewMention() {}, onSubscribedMessage() {},
      thread: (id) => ({ subscribe: async () => {}, post: async (value) => {
        if (id === "slack:C2:") throw new Error("Slack disconnected");
        posts.push([id, value]);
        if (value.markdown?.startsWith("b".repeat(100))) throw new Error("Second Slack post failed");
        return { id: "101.000001" };
      } }),
      initialize: async () => {}, shutdown: async () => {} },
    checkSlackToken: async () => ({}),
    config,
    paths,
    loadCurrentConfig: async () => config,
    sessionStore: { keys: () => [], get: (key) => sessions.get(key), set: async (key, id) => { sessions.set(key, id); } },
    executor: { capabilities: { backgroundResponses: true }, stopAll() {}, runTurn: async (input) => {
      calls.push(input);
      const sessionId = `ses_${input.prompt}`;
      await input.onSession(sessionId);
      if (input.prompt === "revoked") config.allowedSlackChannelIds = ["C3"];
      if (input.prompt === "long") return { sessionId, text: longResult };
      if (input.prompt === "failed") throw new Error("Provider quota exhausted for xoxb-private");
      if (input.prompt === "waiting") {
        waiting.resolve();
        await new Promise((resolve) => input.signal.addEventListener("abort", resolve, { once: true }));
        input.signal.throwIfAborted();
      }
      return { sessionId, text: input.prompt === "empty" ? "" : input.prompt };
    } },
  });
  t.after(() => app.shutdown());
  const releaseLock = await acquireInstanceLock(paths.lock);
  const stopEndpoint = await startDispatchEndpoint(app.dispatch, releaseLock.identity.generation, paths);
  let endpointStopped;
  t.after(async () => { await (endpointStopped ?? stopEndpoint()); await releaseLock(); });
  const { port } = JSON.parse(await readFile(path.join(paths.directory, "dispatch.json"), "utf8"));
  const unauthorized = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST", headers: { connection: "close" }, body: '[{"channel":"C3","prompt":"outside"}]',
  });
  assert.equal(unauthorized.status, 404);
  const outcomes = await dispatchBatch(JSON.stringify([
    { channel: "C2", prompt: "undelivered" },
    { channel: "C3", prompt: "delivered", threadTs: "100.000001", workingDirectory: cwd },
  ]), paths);
  assert.deepEqual(outcomes.map(({ status, errorCode }) => [status, errorCode]), [["failed", "delivery_failed"], ["succeeded", undefined]]);
  assert.deepEqual(calls.map(({ prompt }) => prompt).sort(), ["delivered", "undelivered"]);
  assert.deepEqual(calls.map(({ workingDirectory }) => workingDirectory), [config.workingDirectory, config.workingDirectory]);
  assert.deepEqual(posts, [["slack:C3:", { markdown: "delivered" }]]);
  assert.equal(sessions.get("slack:C3:101.000001"), "ses_delivered");
  assert.equal(sessions.has("slack:C3:100.000001"), false, "a supplied thread ID never redirects dispatch");
  const [revoked] = await app.dispatch([{ channel: "C2", prompt: "revoked" }]);
  assert.equal(revoked.errorCode, "destination_denied");
  assert.equal(revoked.sessionId, "ses_revoked");
  const [denied] = await app.dispatch([{ channel: "C2", prompt: "denied" }]);
  assert.equal(denied.errorCode, "destination_denied");
  assert.deepEqual(calls.slice(2).map(({ prompt }) => prompt), ["revoked"]);

  const [empty] = await app.dispatch([{ channel: "C3", prompt: "empty" }]);
  assert.equal(empty.errorCode, "no_result");
  assert.equal(posts.length, 1);
  assert.deepEqual(calls.slice(3).map(({ prompt }) => prompt), ["empty"]);
  const delivered = calls.find(({ prompt }) => prompt === "delivered");
  assert.equal(delivered.waitForFirstResponse, true);
  await delivered.onResponse({ text: "Later update", sessionId: "ses_delivered" }, new AbortController().signal);
  assert.deepEqual(posts.pop(), ["slack:C3:101.000001", { markdown: "Later update" }]);
  await delivered.onError(new Error("Later OpenCode failure"), new AbortController().signal);
  assert.deepEqual(posts.pop(), ["slack:C3:101.000001", { markdown: "Pipa failed: Later OpenCode failure" }]);

  const [partial] = await app.dispatch([{ channel: "C3", prompt: "long" }]);
  assert.equal(partial.errorCode, "delivery_failed");
  assert.match(partial.threadUrl, /\/C3\/p101000001$/u);
  assert.deepEqual(posts.slice(1), [
    ["slack:C3:", { markdown: "a".repeat(3400) }],
    ["slack:C3:101.000001", { markdown: "b".repeat(3400) }],
  ]);
  assert.equal(sessions.get("slack:C3:101.000001"), "ses_long");
  const [failed] = await app.dispatch([{ channel: "C3", prompt: "failed" }]);
  assert.equal(failed.errorSummary, "Provider quota exhausted for [redacted]");
  for (const prompt of ["undelivered", "failed"]) {
    const call = calls.find((entry) => entry.prompt === prompt);
    const observerSignal = new AbortController().signal;
    assert.deepEqual(await call.onInteraction({ signal: observerSignal }), { type: "cancelled" });
    await call.onError(new Error("no bound root"), observerSignal);
  }
  assert.equal(posts.length, 3, "unbound tasks must not deliver their later responses or controls");

  const file = path.join(cwd, "batch.json");
  await writeFile(file, Buffer.alloc(1024 * 1024));
  assert.equal((await readDispatchFile(file)).length, 1024 * 1024);
  await writeFile(file, Buffer.alloc(1024 * 1024 + 1));
  await assert.rejects(readDispatchFile(file), /exceeds 1 MiB/u);

  const pending = dispatchBatch('[{"channel":"C3","prompt":"waiting"},{"channel":"C3","prompt":"quick"}]', paths);
  await waiting.promise;
  await waitFor(() => sessions.get("slack:C3:101.000001") === "ses_quick");
  app.stop();
  endpointStopped = stopEndpoint();
  assert.deepEqual((await pending).map(({ status, errorCode }) => errorCode ?? status), ["aborted", "succeeded"]);
  await endpointStopped;
});

test("Slack SDK routes allowlisted webhook mentions and subscribed bot replies to Pipa", async (t) => {
  const adapter = createSlackAdapter({ signingSecret: "test", botToken: "xoxb-test", botUserId: "UPIPA", userName: "Pipa" });
  const posts = [];
  const statuses = [];
  const warnings = [];
  // Only outbound Slack APIs are replaced; parsing, routing and authorization are real.
  adapter.postMessage = async (threadId, text) => { posts.push(text); return { id: "reply", threadId, raw: {} }; };
  adapter.addReaction = async () => undefined;
  adapter.removeReaction = async () => undefined;
  adapter._client.assistant.threads.setStatus = async (payload) => { statuses.push(payload); throw new Error("missing_scope"); };
  adapter._client.users.info = async () => { throw new Error("missing_scope"); };
  adapter._client.conversations.info = async () => { throw new Error("missing_scope"); };
  adapter.logger.warn = () => undefined;
  assert.equal(await adapter.lookupUser("U1"), null);
  assert.equal(await adapter.lookupChannel("C1"), "C1");
  const chat = new Chat({ adapters: { slack: adapter }, state: createMemoryState(), concurrency: "concurrent", userName: "Pipa", logger: "silent" });
  const calls = [];
  const historyReads = [];
  const app = await startPipa({
    chat,
    slackFetch: async (url) => {
      historyReads.push(new URL(url));
      return Response.json({ ok: true, messages: [{ ts: "2.0", bot_id: "B1", text: "triage this alert" }] });
    },
    executor: { runTurn: async ({ prompt }) => { calls.push(prompt); return { text: prompt, sessionId: "ses_bot" }; }, stopAll() {} },
    checkSlackToken: async () => ({ ok: true, grantedScopes: slackBotScopes.filter(scope => scope !== "assistant:write") }),
    warn: value => warnings.push(value),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work", allowedSlackChannelIds: ["C1"], allowedSlackBotIds: ["B1"] },
  });
  t.after(() => app.shutdown());
  const send = async (ts, text, extra = {}) => {
    const event = { type: "message", subtype: "bot_message", channel: "C1", bot_id: "B1", ts, text, ...extra };
    const message = await adapter.parseSlackMessage(event, adapter.threadIdForMessageEvent(event));
    const pending = [];
    chat.processMessage(adapter, message.threadId, message, { waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
  };
  await send("1.0", "unmentioned alert");
  assert.deepEqual(calls, []);
  await send("2.0", "<@UPIPA> triage this alert");
  await waitFor(() => posts.length === 1);
  await send("3.0", "more context <#C1> <@U1>", { user: "UAPPBOT", thread_ts: "2.0" });
  await waitFor(() => posts.length === 2);
  await send("4.0", "unlisted bot", { bot_id: "B2", thread_ts: "2.0" });
  await send("5.0", "<@UPIPA> wrong channel", { channel: "C2" });
  await send("6.0", "<@UPIPA> self", { user: "UPIPA" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0], "triage this alert");
  assert.match(calls[1], /^more context.*C1.*U1/u);
  assert.doesNotMatch(calls[1], /triage this alert|Earlier Slack discussion/u);
  assert.equal(historyReads.length, 0);
  assert.deepEqual(posts, calls.map((markdown) => ({ markdown })));
  assert.equal(statuses.length, 2, "the real adapter must still attempt status without assistant:write");
  assert.ok(statuses.every(payload => payload.status === "Working on it..."));
  assert.deepEqual(warnings, []);
});

for (const [backgroundResponses, threadTs] of [[false, null], [true, null], [true, "321.000001"]]) test(`routine scheduler uses an exact destination and binds replies to its fresh session (${backgroundResponses ? "v2" : "v1"}, ${threadTs ? "thread" : "channel"})`, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-routine-app-"));
  const paths = pipaPaths(home);
  let now = "2026-08-29T12:00:00.000Z";
  const config = {
    botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: home,
    allowedSlackChannelIds: ["C123"], allowedSlackUserIds: ["U1"],
  };
  await writePrivateJson(paths.config, config);
  const routine = normalizeRoutine({
    id: "scheduled",
    model: { providerID: "openai", modelID: "model-a" },
    prompt: "  exact $(prompt)\n",
    schedule: { type: "once", at: "2026-08-29T13:00:00Z" },
    timezone: "UTC",
    destination: { channelId: "C123", threadTs },
  }, now);
  await writePrivateJson(paths.routines, { version: 1, routines: [routine] });
  let intervalTick;
  let scheduler;
  let schedulerError;
  const handlers = {};
  const sessions = new Map();
  const subscriptions = [];
  const posts = [];
  const calls = [];
  const retired = [];
  const files = [{ filename: "report.txt", data: Buffer.from("report") }];
  const chat = {
    onNewMention() {},
    onSubscribedMessage(handler) { handlers.subscribed = handler; },
    thread(id) {
      return {
        id,
        channel: { isDM: false, channelVisibility: "private" },
        adapter: { addReaction: async () => undefined, removeReaction: async () => undefined },
        subscribe: async () => subscriptions.push(id),
        post: async (payload) => {
          posts.push({ id, payload });
          if (payload.markdown === "a".repeat(3400)) await writePrivateJson(paths.config, { ...config, allowedSlackChannelIds: ["C999"] });
          return { id: id === "slack:C123:" ? "456.789" : "reply" };
        },
      };
    },
    async initialize() {},
    async shutdown() {},
  };
  const app = await startPipa({
    paths,
    config,
    routinesEnabled: true,
    routineNow: () => now,
    setRoutineInterval(callback) { intervalTick = callback; return { unref() {} }; },
    clearRoutineInterval() {},
    createRoutineScheduler: (options) => {
      scheduler = createRoutineScheduler({ ...options, onError: (error) => { schedulerError = error; } });
      return scheduler;
    },
    chat,
    executor: {
      capabilities: { backgroundResponses },
      async retireRoutineObserver(id) { retired.push(id); },
      async runTurn(input) {
        calls.push(input);
        input.onSession("ses_routine");
        return { ...(calls.length === 1 ? { text: "finished", files } : { text: "continued" }), sessionId: "ses_routine" };
      },
      async abortTurn() {},
      stopAll() {},
    },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: {
      keys: () => [...sessions.keys()],
      get: (key) => sessions.get(key) ?? null,
      async set(key, value) { sessions.set(key, value); },
    },
  });
  const replacementWorkspace = await mkdtemp(path.join(os.tmpdir(), "pipa-routine-reconfigured-"));
  t.after(async () => {
    await app.shutdown();
    await Promise.all([home, replacementWorkspace].map((dir) => rm(dir, { recursive: true, force: true })));
  });
  const modelB = { providerID: "fireworks-ai", modelID: "model-b" };
  const changedConfig = { ...config, workingDirectory: replacementWorkspace, defaultModel: modelB };
  await writePrivateJson(paths.config, changedConfig);
  if (threadTs) sessions.set(`slack:C123:${threadTs}`, "ses_previous");
  now = "2026-08-29T13:00:00.000Z";
  intervalTick();
  await scheduler.drain();
  assert.ifError(schedulerError);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, routine.prompt);
  assert.equal(calls[0].sessionId, null);
  assert.deepEqual(calls[0].model, { providerID: "openai", modelID: "model-a" });
  assert.equal(calls[0].workingDirectory, home);
  assert.equal(calls[0].contextEnvironment.PIPA_CURRENT_SLACK_CHANNEL_ID, "C123");
  assert.equal(calls[0].contextEnvironment.PIPA_CURRENT_SLACK_THREAD_TS, threadTs ?? "");
  const conversationKey = `slack:C123:${threadTs ?? "456.789"}`;
  assert.equal(sessions.get(conversationKey), "ses_routine");
  assert.deepEqual(subscriptions, [conversationKey]);
  assert.deepEqual(retired, threadTs ? ["ses_previous"] : []);
  const completed = await readFile(paths.routines, "utf8");
  assert.equal(JSON.parse(completed).routines[0].status, "completed");
  const expected = [{ id: `slack:C123:${threadTs ?? ""}`, payload: { markdown: "finished", files } }];
  if (backgroundResponses) {
    assert.equal(calls[0].waitForFirstResponse, true);
    assert.equal(calls[0].onError, undefined);
    const observerSignal = new AbortController().signal;
    await calls[0].onResponse({ text: "Native later result" }, observerSignal);
    expected.push({ id: conversationKey, payload: { markdown: "Native later result" } });
    assert.deepEqual(posts, expected);
    assert.equal(await readFile(paths.routines, "utf8"), completed);
    await calls[0].onResponse({ text: `${"a".repeat(3400)}\n${"b".repeat(3400)}` }, observerSignal);
    expected.push({ id: conversationKey, payload: { markdown: "a".repeat(3400) } });
    await calls[0].onResponse({ text: "Denied destination" }, observerSignal);
    await writePrivateJson(paths.config, changedConfig);
    const inactive = JSON.parse(completed);
    inactive.routines[0].status = "inactive";
    await writePrivateJson(paths.routines, inactive);
    await calls[0].onResponse({ text: "Deactivated routine" }, observerSignal);
    await writePrivateJson(paths.routines, { version: 1, routines: [] });
    await calls[0].onResponse({ text: "Deleted routine" }, observerSignal);
    await writeFile(paths.routines, completed);
    if (threadTs) {
      sessions.set(conversationKey, "ses_newer");
      await calls[0].onResponse({ text: "No longer this session's thread" }, observerSignal);
      sessions.set(conversationKey, "ses_routine");
    }
    assert.deepEqual(posts, expected);
    assert.equal(calls.length, 1);
  } else assert.equal(calls[0].onResponse, undefined);

  const replyThread = chat.thread(conversationKey);
  await handlers.subscribed(replyThread, {
    id: "456.790", text: "How many items?", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {},
  });
  await waitFor(() => calls.length === 2);
  assert.equal(calls[1].prompt, "How many items?");
  assert.equal(calls[1].sessionId, "ses_routine");
  assert.deepEqual(calls[1].defaultModel, modelB);
  assert.equal(Object.hasOwn(calls[1], "model"), false, "routine replies retain their session model rather than forcing the new default");
  assert.deepEqual(posts, [...expected, { id: conversationKey, payload: { markdown: "continued" } }]);
});

for (const early of [false, true]) test(early ? "a routine still aborts on a valid early control denial" : "a completed routine ignores stale controls even while card deletion is held", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-routine-card-"));
  const paths = pipaPaths(home);
  const config = { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: home, allowedSlackChannelIds: ["C1"], allowedSlackUserIds: ["U1"] };
  const routine = normalizeRoutine({ id: "scheduled", prompt: "work", schedule: { type: "once", at: "2026-08-29T13:00:00Z" }, timezone: "UTC", destination: { channelId: "C1", threadTs: "1.0" } }, "2026-08-29T12:00:00Z");
  await writePrivateJson(paths.config, config);
  await writePrivateJson(paths.routines, { version: 1, routines: [routine] });
  const result = Promise.withResolvers(), started = Promise.withResolvers(), settled = Promise.withResolvers(), release = Promise.withResolvers();
  const cards = [], posts = [];
  const thread = slackInteractionThread({ posted: cards });
  let execute, action, modalSubmit, deleting = false, aborted = 0;
  thread.adapter.webClient.chat.delete = async () => { deleting = true; await release.promise; };
  thread.post = async (value) => { posts.push(value); return { id: "2.0" }; };
  const app = await startPipa({
    paths, config, routinesEnabled: true,
    createRoutineScheduler(options) { execute = options.execute; return { start() {}, stop() {}, async drain() {} }; },
    chat: { onNewMention() {}, onSubscribedMessage() {}, onAction(handler) { action = handler; }, onModalSubmit(_, handler) { modalSubmit = handler; }, thread: () => thread, async initialize() {}, async shutdown() {} },
    checkSlackToken: async () => ({}),
    sessionStore: { keys: () => [], get: () => "ses_routine", set: async () => {} },
    executor: { capabilities: { backgroundResponses: true }, stopAll() {}, async runTurn(input) { input.onSession("ses_routine"); started.resolve(input); return result.promise; } },
  });
  t.after(async () => { settled.resolve(); release.resolve(); result.resolve({ sessionId: "ses_routine", text: "done" }); await app.shutdown(); await rm(home, { recursive: true, force: true }); });
  const controller = new AbortController();
  const run = execute(routine, { signal: controller.signal, abort(reason) { aborted++; controller.abort(reason); } });
  const input = await started.promise;
  let submissions = 0;
  const control = input.onInteraction({ type: "form", sessionId: "ses_routine", request: { id: "frm_routine", fields: [{ key: "name", type: "string", required: true }] }, signal: new AbortController().signal, settled: settled.promise, submit: async () => { submissions++; } });
  await waitFor(() => cards.length === 1);
  const custom = slackAction(cards[0], "pipa_custom_");
  let modal;
  const click = () => action({ actionId: custom.action_id, value: custom.value, threadId: thread.id, user: { userId: "U1" }, openModal: async value => { modal = value; } });
  await click();
  assert.ok(modal);
  await writePrivateJson(paths.config, { ...config, allowedSlackChannelIds: ["C999"] });
  if (early) {
    await click();
    assert.equal(aborted, 1);
    const denied = assert.rejects(run);
    result.resolve({ sessionId: "ses_routine", text: "done" });
    await denied;
    settled.resolve();
    release.resolve();
    await control;
    return;
  }
  const lateAuthorization = click();
  settled.resolve();
  await lateAuthorization;
  assert.equal(aborted, 0, "a denial finishing after native cutoff must not abort while the executor is still returning its result");
  await writePrivateJson(paths.config, config);
  result.resolve({ sessionId: "ses_routine", text: "done" });
  assert.equal((await run).status, "succeeded");
  await waitFor(() => deleting);
  await writePrivateJson(paths.routines, { version: 1, routines: [{ ...routine, status: "completed", nextRunAt: null }] });
  await click();
  await modalSubmit({ privateMetadata: modal.privateMetadata, relatedThread: thread, user: { userId: "U1" }, values: { answer: "late" } });
  assert.equal(aborted, 0);
  assert.equal(submissions, 0);
  await input.onResponse({ text: "still continuing" }, new AbortController().signal);
  assert.deepEqual(posts, [{ markdown: "done" }, { markdown: "still continuing" }]);
  release.resolve();
  await control;
});

test("routine scheduler distinguishes unavailable config from a disallowed destination", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-routine-app-"));
  const paths = pipaPaths(home);
  let now = "2026-08-29T12:00:00.000Z";
  const config = {
    botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: home,
    allowedSlackChannelIds: ["C123"], allowedSlackUserIds: [],
  };
  await writePrivateJson(paths.config, config);
  const routine = normalizeRoutine({
    id: "denied",
    prompt: "do work",
    schedule: { type: "recurring", frequency: "hours", interval: 1, times: [], weekdays: [], until: null },
    timezone: "UTC",
    destination: { channelId: "C123", threadTs: null },
  }, now);
  await writePrivateJson(paths.routines, { version: 1, routines: [routine] });
  let intervalTick;
  let scheduler;
  let calls = 0;
  const app = await startPipa({
    paths,
    config,
    routinesEnabled: true,
    routineNow: () => now,
    setRoutineInterval(callback) { intervalTick = callback; return { unref() {} }; },
    clearRoutineInterval() {},
    createRoutineScheduler: (options) => {
      scheduler = createRoutineScheduler(options);
      return scheduler;
    },
    chat: { onNewMention() {}, onSubscribedMessage() {}, thread() { throw new Error("must not deliver"); }, async initialize() {}, async shutdown() {} },
    executor: { async runTurn() { calls += 1; }, async abortTurn() {}, stopAll() {} },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
  });
  await writeFile(paths.config, "{");
  now = "2026-08-29T13:00:00.000Z";
  intervalTick();
  await scheduler.drain();
  const failed = JSON.parse(await readFile(paths.routines, "utf8")).routines[0];
  assert.equal(failed.status, "active");
  assert.equal(failed.lastRun.status, "failed");
  assert.equal(failed.lastRun.errorCode, "executor_failed");

  await writePrivateJson(paths.config, { ...config, allowedSlackChannelIds: ["C999"] });
  now = "2026-08-29T14:00:00.000Z";
  intervalTick();
  await scheduler.drain();
  const denied = JSON.parse(await readFile(paths.routines, "utf8")).routines[0];
  assert.equal(calls, 0);
  assert.equal(denied.lastRun.status, "denied");
  assert.equal(denied.lastRun.errorCode, "destination_denied");
  await app.shutdown();
});

for (const backgroundResponses of [false, true]) test(`routine deactivation after execution suppresses final delivery (${backgroundResponses ? "v2" : "v1"})`, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-routine-app-"));
  const paths = pipaPaths(home);
  let now = "2026-08-29T12:00:00.000Z";
  const config = {
    botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: home,
    allowedSlackChannelIds: ["C123"], allowedSlackUserIds: [],
  };
  await writePrivateJson(paths.config, config);
  const routine = normalizeRoutine({
    id: "cancelled",
    prompt: "do work",
    schedule: { type: "once", at: "2026-08-29T13:00:00Z" },
    timezone: "UTC",
    destination: { channelId: "C123", threadTs: null },
  }, now);
  await writePrivateJson(paths.routines, { version: 1, routines: [routine] });
  let intervalTick;
  let finish;
  let started = false;
  let scheduler;
  const posts = [];
  const retired = [];
  const app = await startPipa({
    paths,
    config,
    routinesEnabled: true,
    routineNow: () => now,
    setRoutineInterval(callback) { intervalTick = callback; return { unref() {} }; },
    clearRoutineInterval() {},
    createRoutineScheduler: (options) => {
      scheduler = createRoutineScheduler(options);
      return scheduler;
    },
    chat: {
      onNewMention() {}, onSubscribedMessage() {},
      thread(id) { return { id, post: async (payload) => posts.push(payload) }; },
      async initialize() {}, async shutdown() {},
    },
    executor: {
      capabilities: { backgroundResponses },
      async retireRoutineObserver(id) { retired.push(id); },
      async runTurn(input) {
        await input.onSession("ses_cancelled");
        started = true;
        await new Promise((resolve) => finish = resolve);
        return { text: "must not post", sessionId: "ses_cancelled" };
      },
      async abortTurn() {},
      stopAll() {},
    },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
  });
  now = "2026-08-29T13:00:00.000Z";
  intervalTick();
  await waitFor(() => started);
  const state = JSON.parse(await readFile(paths.routines, "utf8"));
  state.routines[0].status = "inactive";
  state.routines[0].nextRunAt = null;
  await writePrivateJson(paths.routines, state);
  finish();
  await scheduler.drain();
  assert.deepEqual(posts, []);
  assert.deepEqual(retired, backgroundResponses ? ["ses_cancelled"] : []);
  assert.equal(JSON.parse(await readFile(paths.routines, "utf8")).routines[0].lastRun, null);
  await app.shutdown();
});

test("startup cleans up Chat when restored subscription setup fails", async () => {
  const events = [];
  const chat = {
    onNewMention() {},
    onSubscribedMessage() {},
    thread() { return { subscribe: async () => { throw new Error("restore failed"); } }; },
    async initialize() { events.push("initialized"); },
    async shutdown() { events.push("shutdown"); },
  };
  const executor = { runTurn: async () => undefined, stopAll: () => events.push("stopped") };
  await assert.rejects(startPipa({
    chat,
    executor,
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => ["slack:C1:1"], get: () => "ses_1", set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  }), /restore failed/u);
  assert.deepEqual(events, ["stopped", "shutdown"]);
});

for (const pauseAt of ["auth", "slack"]) {
  test(`Socket startup cancellation during ${pauseAt} prevents later work`, async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const events = [];
    const pause = async (phase) => {
      if (phase === pauseAt) { entered.resolve(); await resume.promise; }
    };
    const starting = startPipa({
      signal: controller.signal,
      config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
      checkSlackToken: async () => { await pause("auth"); return { ok: true }; },
      sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
      state: { connect: async () => undefined },
      chat: {
        onNewMention() {}, onSubscribedMessage() {},
        async initialize() { events.push("slack-start"); await pause("slack"); },
        async shutdown() { events.push("slack-stop"); },
      },
      startServer: async () => {
        events.push("server-start");
        return { baseUrl: "http://127.0.0.1:1", stop() { events.push("server-stop"); }, wait: async () => undefined };
      },
      createExecutor: () => ({ runTurn: async () => undefined, stopAll() { events.push("executor-stop"); } }),
      createRoutineScheduler: () => ({ start() { events.push("scheduler-start"); }, stop() {}, drain: async () => undefined }),
    });
    await entered.promise;
    const rejected = assert.rejects(starting, /cancelled startup/);
    controller.abort(new Error("cancelled startup"));
    resume.resolve();
    await rejected;
    assert.equal(events.includes("scheduler-start"), false);
    if (pauseAt === "auth") assert.deepEqual(events, []);
    else {
      assert.equal(events.includes("server-stop"), true);
      assert.equal(events.includes("slack-stop"), true);
    }
  });
}

test("startup timeout shuts Chat down", async () => {
  const events = [];
  const chat = {
    onNewMention() {},
    onSubscribedMessage() {},
    async initialize() { await new Promise(() => undefined); },
    async shutdown() { events.push("shutdown"); },
  };
  await assert.rejects(startPipa({
    chat,
    state: { connect: async () => undefined },
    startupTimeoutMs: 5,
    checkSlackToken: async () => ({ ok: true }),
    executor: { runTurn: async () => undefined, stopAll: () => events.push("stopped") },
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  }), /startup timed out/u);
  assert.deepEqual(events, ["stopped", "shutdown"]);
});

test("default Chat startup can finish after 30 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = Promise.withResolvers();
  const initialized = Promise.withResolvers();
  const starting = startPipa({
    chat: { onNewMention() {}, onSubscribedMessage() {},
      initialize() { entered.resolve(); return initialized.promise; }, async shutdown() {} },
    state: { connect: async () => undefined },
    checkSlackToken: async () => ({ ok: true }),
    executor: { stopAll() {} },
    sessionStore: { keys: () => [] },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  await entered.promise;
  t.mock.timers.tick(30_001);
  initialized.resolve();
  const app = await starting;
  await app.shutdown();
});

for (const startupTimeoutMs of [undefined, 60_000]) test(`aborting pending Chat initialization cleans resources (deadline ${startupTimeoutMs})`, { timeout: 1_000 }, async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers();
  const events = [];
  const reason = new Error("cancel pending initialization");
  const starting = startPipa({
    routinesEnabled: true, signal: controller.signal, startupTimeoutMs,
    chat: { onNewMention() {}, onSubscribedMessage() {},
      initialize() { entered.resolve(); return new Promise(() => undefined); },
      async shutdown() { events.push("chat-stop"); } },
    state: { connect: async () => undefined },
    checkSlackToken: async () => ({ ok: true }),
    executor: { stopAll() { events.push("executor-stop"); } },
    server: { stop() { events.push("server-stop"); }, async wait() { events.push("server-wait"); } },
    createRoutineScheduler: () => ({ start() { assert.fail("must not start routines"); },
      stop() { events.push("scheduler-stop"); }, async drain() { events.push("scheduler-drain"); } }),
    sessionStore: { keys: () => [] },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  await entered.promise;
  const rejected = assert.rejects(starting, (error) => error === reason);
  controller.abort(reason);
  await rejected;
  assert.deepEqual(events, ["scheduler-stop", "executor-stop", "scheduler-stop", "scheduler-drain", "executor-stop", "chat-stop", "server-stop", "server-wait"]);
  assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
});

test("surfaces an unexpected owned-server exit and still shuts Slack down", async () => {
  let failServer;
  let serverStopped = false;
  const serverWait = new Promise((_, reject) => failServer = reject);
  const events = [];
  let stopReason;
  const failure = new Error("server exited");
  const app = await startPipa({
    chat: {
      onNewMention() {},
      onSubscribedMessage() {},
      async initialize() {},
      async shutdown() { events.push("slack:stop"); },
    },
    state: { connect: async () => undefined },
    checkSlackToken: async () => ({ ok: true }),
    executor: { runTurn: async () => undefined, stopAll: (reason) => { stopReason = reason; events.push("executor:stop"); } },
    server: {
      baseUrl: "http://127.0.0.1:54321",
      owned: true,
      wait: () => serverWait,
      stop() { if (!serverStopped) { serverStopped = true; events.push("server:stop"); } },
    },
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  failServer(failure);
  await assert.rejects(app.wait(), /server exited/u);
  await assert.rejects(app.shutdown(), (error) => error === failure);
  assert.equal(stopReason, failure);
  assert.deepEqual(events, ["executor:stop", "slack:stop", "server:stop"]);
});

test("shutdown returns after its deadline when Chat does not disconnect", async () => {
  let serverStopped = false;
  const chat = {
    onNewMention() {},
    onSubscribedMessage() {},
    async initialize() {},
    async shutdown() { await new Promise(() => undefined); },
  };
  const app = await startPipa({
    chat,
    state: { connect: async () => undefined },
    startupTimeoutMs: 50,
    shutdownTimeoutMs: 5,
    checkSlackToken: async () => ({ ok: true }),
    executor: { runTurn: async () => undefined, stopAll() {} },
    server: {
      baseUrl: "http://127.0.0.1:54321",
      owned: true,
      wait: async () => undefined,
      stop() { serverStopped = true; },
    },
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work" },
  });
  await assert.rejects(app.shutdown(), /shutdown timed out/u);
  assert.equal(serverStopped, true);
});

test("permission cards disappear when OpenCode no longer lists the request", async () => {
  const posts = [];
  const deleted = [];
  const thread = slackInteractionThread({ posted: posts, deleted });
  let mention;
  let actionHandler;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction(ids, handler) { actionHandler = handler ?? ids; },
    async initialize() {},
    async shutdown() {},
  };
  await startInteractionPipa(chat, {
    runTurn: async ({ onInteraction, onPermissionsReconciled }) => {
      const decision = onInteraction({
        type: "permission",
        sessionId: "ses_1",
        request: { id: "per_1", permission: "external_directory", patterns: ["/outside"] },
        signal: AbortSignal.timeout(5000),
      });
      await new Promise((resolve) => setImmediate(resolve));
      onPermissionsReconciled({ sessionId: "ses_1", requestIds: new Set() });
      return { text: (await decision).type, sessionId: "ses_1" };
    },
    stopAll() {},
  });
  await mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(posts.filter((post) => post.blocks?.[0]?.text?.text === "Permission requested").length, 1);
  assert.deepEqual(deleted, [{ channel: "C1", ts: "1.0" }]);
  const ephemeral = [];
  const action = slackAction(posts[0], "pipa_permission_");
  await actionHandler({
    actionId: action.action_id,
    value: action.value,
    user: { userId: "U1" },
    thread: { ...thread, postEphemeral: async (...args) => ephemeral.push(args) },
  });
  assert.deepEqual(ephemeral, []);
});

test("shutdown expires active interaction cards", async () => {
  const posts = [];
  const deleted = [];
  const thread = slackInteractionThread({ posted: posts, deleted });
  let mention;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction() {},
    async initialize() {},
    async shutdown() {},
  };
  const app = await startInteractionPipa(chat, {
    runTurn: async ({ onInteraction }) => {
      await onInteraction({
        type: "permission",
        sessionId: "ses_1",
        request: { id: "per_1", permission: "external_directory", patterns: ["/outside"] },
        signal: AbortSignal.timeout(5000),
      });
      return { text: "done", sessionId: "ses_1" };
    },
    stopAll() {},
  });
  await mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {} });
  await waitFor(() => posts.length === 1);
  await app.shutdown();
  assert.deepEqual(deleted, [{ channel: "C1", ts: "1.0" }]);
});

test("interaction registry uses Block Kit selectors in Slack", async () => {
  const posted = [];
  const updated = [];
  const thread = {
    id: "slack:C1:1.0",
    adapter: { webClient: { chat: {
      postMessage: async (message) => { posted.push(message); return { ts: "2.0" }; },
      update: async (message) => { updated.push(message); },
    } } },
    channel: { isDM: false, channelVisibility: "private" },
    subscribe: async () => undefined,
    post: async () => undefined,
  };
  let actionHandler;
  let mention;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction(ids, handler) { actionHandler = handler ?? ids; },
    async initialize() {},
    async shutdown() {},
  };
  void startInteractionPipa(chat, {
    runTurn: async ({ onInteraction }) => {
      const decision = await onInteraction({
        type: "question",
        request: { questions: [
          { header: "First", question: "Choose one", options: [{ label: "A" }, { label: "B" }] },
          { header: "Second", question: "Choose many", multiple: true, options: [{ label: "C" }, { label: "D" }] },
        ] },
        signal: AbortSignal.timeout(5000),
      });
      return { text: decision.answers[0].join(","), sessionId: "ses_1" };
    },
    stopAll() {},
  }).then(() => mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", fullName: "Lola", isMe: false, isBot: false }, raw: {} }));

  await new Promise((resolve) => setTimeout(resolve, 20));
  const radio = posted[0].blocks.find((block) => block.type === "actions").elements[0];
  assert.equal(radio.type, "radio_buttons");
  await actionHandler({ actionId: radio.action_id, value: radio.options[0].value, user: { fullName: "lola" }, thread });
  assert.equal(updated.length, 0);
  const firstSubmit = slackAction(posted[0], "pipa_submit_");
  await actionHandler({ actionId: firstSubmit.action_id, value: firstSubmit.value, user: { fullName: "lola" }, thread });
  await waitFor(() => updated.length === 1);
  const checkbox = updated[0].blocks.find((block) => block.type === "actions" && block.elements[0].type === "checkboxes").elements[0];
  assert.equal(checkbox.type, "checkboxes");
  await actionHandler({ actionId: checkbox.action_id, raw: { actions: [{ action_id: checkbox.action_id, selected_options: checkbox.options }] }, user: { fullName: "lola" }, thread });
  const submitButton = updated[0].blocks.at(-1).elements.find((element) => element.action_id.startsWith("pipa_submit_"));
  await actionHandler({ actionId: submitButton.action_id, value: submitButton.value, user: { fullName: "lola" }, thread });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(updated[1].blocks[1].text.text, "Lola selected: “A”, “C”, “D”.");
});

test("custom answers explicitly replace prior checkbox selections for the current question", async () => {
  for (const nested of [false, true]) {
    const posted = [], updated = [], submitted = [];
    const thread = slackInteractionThread({ posted, updated });
    const interactions = createPendingInteractions(["U1"]);
    const question = { question: "Which snacks?", multiple: true, custom: true, options: [{ label: "Apple" }, { label: "Plum" }] };
    const decision = interactions.onInteraction({ thread }, {
      type: "question", sessionId: "ses_custom", signal: AbortSignal.timeout(5000),
      request: nested ? { questions: [{ question: "Name?", custom: true }, question] } : question,
      submit: async value => { submitted.push(value); },
    });
    try {
      await waitFor(() => posted.length === 1);
      let modal;
      const openCustom = async card => {
        const custom = slackAction(card, "pipa_custom_");
        await interactions.onAction({ actionId: custom.action_id, value: custom.value, threadId: thread.id, user: { userId: "U1" }, openModal: async value => { modal = value; } });
      };
      const answer = value => interactions.onCustomAnswer({ privateMetadata: modal.privateMetadata, values: { answer: value }, user: { userId: "U1" }, relatedThread: thread });
      if (nested) {
        await openCustom(posted[0]);
        assert.equal(modal.children[0].label, "Answer");
        await answer("Orbit");
        await waitFor(() => updated.length === 1);
      }
      const card = nested ? updated[0] : posted[0];
      const select = slackAction(card, "pipa_select_");
      assert.equal(select.type, "checkboxes");
      await interactions.onAction({ actionId: select.action_id, threadId: thread.id, user: { userId: "U1" }, raw: { actions: [{ action_id: select.action_id, selected_options: select.options }] } });
      await openCustom(card);
      assert.equal(modal.children[0].label, "Answer (replaces checkbox selections)");
      await answer("Pear");
      const expected = { type: "answer", answers: nested ? [["Orbit"], ["Pear"]] : [["Pear"]] };
      assert.deepEqual(await decision, expected);
      assert.deepEqual(submitted, [expected]);
    } finally { await interactions.close(); await decision.catch(() => undefined); }
  }
});

test("stale custom-answer modals cannot answer the next question after another participant skips", async () => {
  const posted = [], updated = [], submitted = [];
  const thread = slackInteractionThread({ posted, updated });
  const interactions = createPendingInteractions(["U1", "U2"]);
  const decision = interactions.onInteraction({ thread }, {
    type: "question", sessionId: "ses_custom", signal: AbortSignal.timeout(5000),
    request: { questions: [
      { question: "First?", custom: true, required: false },
      { question: "Second?", custom: true, required: true },
    ] }, submit: async value => { submitted.push(value); },
  });
  try {
    await waitFor(() => posted.length === 1);
    const openCustom = async card => {
      let modal;
      const custom = slackAction(card, "pipa_custom_");
      await interactions.onAction({ actionId: custom.action_id, value: custom.value, threadId: thread.id, user: { userId: "U1" }, openModal: async value => { modal = value; } });
      return modal;
    };
    const first = await openCustom(posted[0]);
    const skip = slackAction(posted[0], "pipa_skip_");
    await interactions.onAction({ actionId: skip.action_id, value: skip.value, threadId: thread.id, user: { userId: "U2" } });
    await waitFor(() => updated.length === 1);
    await interactions.onCustomAnswer({ privateMetadata: first.privateMetadata, values: { answer: "Stale" }, user: { userId: "U1" }, relatedThread: thread });
    assert.deepEqual(submitted, []);
    assert.equal(updated.length, 1);
    const second = await openCustom(updated[0]);
    assert.notEqual(first.privateMetadata, second.privateMetadata);
    await interactions.onCustomAnswer({ privateMetadata: second.privateMetadata, values: { answer: "Current" }, user: { userId: "U1" }, relatedThread: thread });
    assert.deepEqual((await decision).answers, [null, ["Current"]]);
    assert.equal(submitted.length, 1);
  } finally { await interactions.close(); await decision.catch(() => undefined); }
});

test("question Submit uses current Slack state after an older selection finishes authorization last", async () => {
  const posted = [];
  const thread = slackInteractionThread({ posted });
  const interactions = createPendingInteractions(["U1"]);
  const older = Promise.withResolvers();
  let pause = false;
  let paused = false;
  const submitted = [];
  const decision = interactions.onInteraction({ thread, authorize: async () => {
    if (pause) { pause = false; paused = true; await older.promise; }
  } }, {
    type: "question", sessionId: "ses_selection", signal: AbortSignal.timeout(5000),
    request: { id: "q_selection", questions: [{ question: "Which snacks?", multiple: true, options: [{ label: "Apple" }, { label: "Plum" }] }] },
    submit: async value => { submitted.push(value); },
  });
  try {
    await waitFor(() => posted.length === 1);
    const select = slackAction(posted[0], "pipa_select_");
    const submit = slackAction(posted[0], "pipa_submit_");
    const blockId = posted[0].blocks.find(block => block.elements?.includes(select)).block_id;
    const event = action => ({ actionId: action.action_id, value: action.value, threadId: thread.id, user: { userId: "U1" } });
    pause = true;
    const first = interactions.onAction({ ...event(select), raw: { actions: [{ action_id: select.action_id, selected_options: [select.options[0]] }] } });
    await waitFor(() => paused);
    await interactions.onAction({ ...event(select), raw: { actions: [{ action_id: select.action_id, selected_options: select.options }] } });
    older.resolve();
    await first;
    const click = state => interactions.onAction({ ...event(submit), raw: { state: { values: { [blockId]: { [select.action_id]: state } } } } });
    await click({ type: "checkboxes", selected_options: [] });
    assert.equal(submitted.length, 0, "Clearing all checkboxes must not submit an older cached choice");
    await click({ type: "checkboxes", selected_options: select.options });
    assert.deepEqual(await decision, { type: "answer", answers: [["Apple", "Plum"]] });
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0].answers, [["Apple", "Plum"]]);
  } finally { older.resolve(); await interactions.close(); await decision.catch(() => undefined); }
});

test("question Submit accepts a radio selection from Slack state without a prior selection event", async () => {
  const posted = [];
  const thread = slackInteractionThread({ posted });
  const interactions = createPendingInteractions(["U1"]);
  let submitted;
  const decision = interactions.onInteraction({ thread }, {
    type: "question", sessionId: "ses_radio", signal: AbortSignal.timeout(5000),
    request: { id: "q_radio", questions: [{ question: "Pick", options: [{ label: "Pear" }] }] },
    submit: async value => { submitted = value; },
  });
  try {
    await waitFor(() => posted.length === 1);
    const select = slackAction(posted[0], "pipa_select_");
    const submit = slackAction(posted[0], "pipa_submit_");
    const blockId = posted[0].blocks.find(block => block.elements?.includes(select)).block_id;
    await interactions.onAction({ actionId: submit.action_id, value: submit.value, threadId: thread.id, user: { userId: "U1" }, raw: {
      state: { values: { [blockId]: { [select.action_id]: { type: "radio_buttons", selected_option: select.options[0] } } } },
    } });
    assert.deepEqual(submitted, { type: "answer", answers: [["Pear"]] });
    assert.deepEqual(await decision, submitted);
  } finally { await interactions.close(); await decision.catch(() => undefined); }
});

test("question Submit cannot replay a previous question's Slack state into the next question", async () => {
  const posted = [], updated = [];
  const thread = slackInteractionThread({ posted, updated });
  const interactions = createPendingInteractions(["U1"]);
  const submitted = [];
  const decision = interactions.onInteraction({ thread }, {
    type: "question", sessionId: "ses_questions", signal: AbortSignal.timeout(5000),
    request: { id: "q_two", questions: [
      { question: "First", options: [{ label: "Apple" }] },
      { question: "Second", options: [{ label: "Apple" }, { label: "Pear" }] },
    ] }, submit: async value => { submitted.push(value); },
  });
  try {
    await waitFor(() => posted.length === 1);
    const event = (message, option) => {
      const select = slackAction(message, "pipa_select_");
      const submit = slackAction(message, "pipa_submit_");
      const blockId = message.blocks.find(block => block.elements?.includes(select)).block_id;
      return { actionId: submit.action_id, value: submit.value, threadId: thread.id, user: { userId: "U1" }, raw: {
        state: { values: { [blockId]: { [select.action_id]: { type: "radio_buttons", selected_option: select.options[option] } } } },
      } };
    };
    const first = event(posted[0], 0);
    await interactions.onAction(first);
    await waitFor(() => updated.length === 1);
    await interactions.onAction(first);
    assert.equal(submitted.length, 0, "Old Submit must not answer the next question, even when it shares an option");
    await interactions.onAction(event(updated[0], 1));
    assert.deepEqual((await decision).answers, [["Apple"], ["Pear"]]);
    assert.equal(submitted.length, 1);
  } finally { await interactions.close(); await decision.catch(() => undefined); }
});

test("interaction registry restricts custom answers to allowed users", async () => {
  const posted = [];
  const updated = [];
  const thread = {
    id: "slack:C1:1.0",
    adapter: { webClient: { chat: {
      postMessage: async (message) => { posted.push(message); return { ts: "2.0" }; },
      update: async (message) => { updated.push(message); },
    } } },
    channel: { isDM: false, channelVisibility: "private" },
    subscribe: async () => undefined,
    post: async () => undefined,
  };
  let actionHandler;
  let customAnswerHandler;
  let mention;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction(ids, handler) { actionHandler = handler ?? ids; },
    onModalSubmit(_, handler) { customAnswerHandler = handler; },
    async initialize() {},
    async shutdown() {},
  };
  let decision;
  void startInteractionPipa(chat, {
    runTurn: async ({ onInteraction }) => {
      decision = await onInteraction({
        type: "question",
        request: { header: "Project name", question: "What should we call it?", custom: true, options: [] },
        signal: AbortSignal.timeout(5000),
      });
      return { text: "done", sessionId: "ses_1" };
    },
    stopAll() {},
  }, { allowedSlackUserIds: ["U1"] }).then(() => mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {} }));

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(posted[0].blocks.some((block) => block.elements?.some((element) => ["radio_buttons", "checkboxes"].includes(element.type))), false);
  const custom = posted[0].blocks.at(-1).elements.find((element) => element.action_id.startsWith("pipa_custom_"));
  let modal;
  await actionHandler({ actionId: custom.action_id, value: custom.value, user: { userId: "U1" }, thread, openModal: async value => { modal = value; } });
  await customAnswerHandler({ privateMetadata: modal.privateMetadata, values: { answer: "Wrong" }, user: { userId: "U2", fullName: "other" }, relatedThread: thread });
  assert.equal(decision, undefined);
  await customAnswerHandler({ privateMetadata: modal.privateMetadata, values: { answer: "Orbit" }, user: { userId: "U1", fullName: "lola" }, relatedThread: thread });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(decision, { type: "answer", answers: [["Orbit"]], selectedBy: "Lola" });
  assert.equal(updated[0].blocks[1].text.text, "Lola selected: “Orbit”.");
});

test("interaction registry renders permission card and resolves with reply value", async () => {
  const posts = [];
  const thread = slackInteractionThread({ posted: posts });
  let actionHandler;
  let mention;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction(ids, handler) { actionHandler = handler ?? ids; },
    async initialize() {},
    async shutdown() {},
  };
  let resolvedDecision;
  (async () => {
    const executor = {
      runTurn: async ({ onInteraction, onSession }) => {
        await onSession("ses_1");
        const decision = await onInteraction({
          type: "permission",
          sessionId: "ses_1",
          request: { id: "perm_1", permission: "external_directory", patterns: ["/outside"], tool: { name: "glob", input: { pattern: "agents/**/*" } } },
          signal: AbortSignal.timeout(5000),
        });
        resolvedDecision = decision;
        return { text: "done", sessionId: "ses_1" };
      },
      stopAll() {},
    };
    await startInteractionPipa(chat, executor);
    await mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {} });
  })();

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].blocks[0].text.text, "Permission requested");
  assert.match(posts[0].blocks[1].text.text, /Tool: glob\nPattern: agents\/\*\*\/*/u);

  const action = slackAction(posts[0], "pipa_permission_");
  await actionHandler({ actionId: action.action_id, value: action.value, user: { userId: "U1" }, thread, messageId: "msg_1" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(resolvedDecision, { type: "reply", reply: "once" });
});

test("permission decisions explain the selected scope", async () => {
  const posts = [];
  const edits = [];
  const thread = slackInteractionThread({ posted: posts, updated: edits });
  let actionHandler;
  let mention;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction(ids, handler) { actionHandler = handler ?? ids; },
    async initialize() {},
    async shutdown() {},
  };
  void startInteractionPipa(chat, {
    runTurn: async ({ onInteraction }) => {
      await onInteraction({
        type: "permission",
        sessionId: "ses_1",
        request: { id: "perm_1", permission: "external_directory", patterns: ["/outside"], tool: { name: "glob", input: { pattern: "agents/**/*" } } },
        signal: AbortSignal.timeout(5000),
      });
      return { text: "done", sessionId: "ses_1" };
    },
    stopAll() {},
  }).then(() => mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {} }));

  await waitFor(() => posts.length === 1);
  const action = slackAction(posts[0], "pipa_permission_reject_");
  await actionHandler({ actionId: action.action_id, value: action.value, user: { fullName: "lola" }, thread });
  await waitFor(() => edits.length === 1);
  assert.equal(edits[0].blocks[0].text.text, "Permission rejected");
  assert.match(edits[0].blocks[1].text.text, /Rejected by Lola\. Blocked `glob agents\/\*\*\/\*`\. OpenCode may cancel related requests from the same batch\./u);
});

test("permission cards in separate Slack threads do not block one another", async () => {
  const posts = [];
  let request = 0;
  const threads = ["slack:C1:1.0", "slack:C1:2.0"].map((id) => slackInteractionThread({ id, posted: posts }));
  let mention;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction() {},
    async initialize() {},
    async shutdown() {},
  };
  void startInteractionPipa(chat, {
    runTurn: ({ onInteraction }) => onInteraction({
      type: "permission",
      sessionId: "ses_1",
      request: { id: `perm_${++request}`, permission: "external_directory", patterns: ["/outside"] },
      signal: AbortSignal.timeout(5000),
    }).then(() => ({ text: "done", sessionId: "ses_1" })),
    stopAll() {},
  }).then(() => Promise.all(threads.map((thread) => mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {} }))));

  await waitFor(() => posts.length === 2);
  assert.deepEqual(posts.map((post) => post.thread_ts).sort(), ["1.0", "2.0"]);
});

test("interaction registry queues concurrent permission cards", async () => {
  const posts = [];
  const thread = slackInteractionThread({ posted: posts });
  let actionHandler;
  let mention;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction(ids, handler) { actionHandler = handler ?? ids; },
    async initialize() {},
    async shutdown() {},
  };
  void startInteractionPipa(chat, {
    runTurn: ({ onInteraction }) => Promise.all([
      onInteraction({ type: "permission", sessionId: "ses_1", request: { id: "perm_1", permission: "read", patterns: ["one"] }, signal: AbortSignal.timeout(5000) }),
      onInteraction({ type: "permission", sessionId: "ses_1", request: { id: "perm_2", permission: "read", patterns: ["two"] }, signal: AbortSignal.timeout(5000) }),
    ]).then(() => ({ text: "done", sessionId: "ses_1" })),
    stopAll() {},
  }).then(() => mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {} }));

  await waitFor(() => posts.length === 1);
  let action = slackAction(posts[0], "pipa_permission_once_");
  await actionHandler({ actionId: action.action_id, value: action.value, thread });
  await waitFor(() => posts.length === 2);
  action = slackAction(posts[1], "pipa_permission_once_");
  await actionHandler({ actionId: action.action_id, value: action.value, thread });
});

test("another user can answer an active question when the allowlist is empty", async () => {
  const posts = [];
  const thread = slackInteractionThread({ posted: posts });
  let actionHandler;
  let mention;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction(ids, handler) { actionHandler = handler ?? ids; },
    async initialize() {},
    async shutdown() {},
  };
  let resolvedDecision = null;
  (async () => {
    const executor = {
      runTurn: async ({ onInteraction, onSession }) => {
        await onSession("ses_1");
        const decision = await onInteraction({
          type: "question",
          sessionId: "ses_1",
          request: { id: "req_1", questions: [{ header: "Q", question: "Pick", options: [{ label: "X" }] }] },
          signal: AbortSignal.timeout(5000),
        });
        resolvedDecision = decision;
        return { text: "done", sessionId: "ses_1" };
      },
      stopAll() {},
    };
    await startInteractionPipa(chat, executor);
    await mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {} });
  })();

  await new Promise((resolve) => setTimeout(resolve, 20));
  const radio = posts[0].blocks.find((block) => block.type === "actions").elements[0];
  await actionHandler({
    actionId: radio.action_id,
    value: radio.options[0].value,
    user: { userId: "U2" },
    thread,
    messageId: "msg_1",
  });
  assert.equal(resolvedDecision, null);
  const submit = slackAction(posts[0], "pipa_submit_");
  await actionHandler({ actionId: submit.action_id, value: submit.value, user: { userId: "U2" }, thread, messageId: "msg_1" });
  await waitFor(() => resolvedDecision);
  assert.deepEqual(resolvedDecision, { type: "answer", answers: [["X"]] });
});

test("only allowed users can answer an active question", async () => {
  const posts = [];
  const thread = slackInteractionThread({ posted: posts });
  let actionHandler;
  let mention;
  const chat = {
    onNewMention(handler) { mention = handler; },
    onSubscribedMessage() {},
    onAction(ids, handler) { actionHandler = handler ?? ids; },
    async initialize() {},
    async shutdown() {},
  };
  let resolvedDecision = null;
  void startInteractionPipa(chat, {
    runTurn: async ({ onInteraction }) => {
      resolvedDecision = await onInteraction({
        type: "question",
        request: { questions: [{ header: "Q", question: "Pick", options: [{ label: "X" }] }] },
        signal: AbortSignal.timeout(5000),
      });
      return { text: "done", sessionId: "ses_1" };
    },
    stopAll() {},
  }, { allowedSlackUserIds: ["U1"] }).then(() => mention(thread, { text: "@Pipa go", author: { id: "U1", userId: "U1", isMe: false, isBot: false }, raw: {} }));

  await waitFor(() => posts.length === 1);
  const radio = posts[0].blocks.find((block) => block.type === "actions").elements[0];
  const submit = slackAction(posts[0], "pipa_submit_");
  await actionHandler({ actionId: radio.action_id, value: radio.options[0].value, user: { userId: "U2" }, thread });
  await actionHandler({ actionId: submit.action_id, value: submit.value, user: { userId: "U2" }, thread });
  assert.equal(resolvedDecision, null);

  await actionHandler({ actionId: radio.action_id, value: radio.options[0].value, user: { userId: "U1" }, thread });
  await actionHandler({ actionId: submit.action_id, value: submit.value, user: { userId: "U1" }, thread });
  await waitFor(() => resolvedDecision);
  assert.deepEqual(resolvedDecision, { type: "answer", answers: [["X"]] });
});

test("native rejection retains the same editable controls until acceptance", async () => {
  const posted = [], updated = [];
  const thread = slackInteractionThread({ posted, updated });
  const interactions = createPendingInteractions(["U1"]);
  let attempts = 0, resolved = false;
  const acceptance = Promise.withResolvers();
  const result = interactions.onInteraction({ thread }, {
    type: "question", sessionId: "ses_retry", signal: AbortSignal.timeout(5000),
    request: { id: "q_retry", questions: [{ question: "Pick", options: [{ label: "X" }], custom: true }] },
    submit: async () => { if (++attempts === 1) throw new Error("Native answer rejected"); await acceptance.promise; },
  }).then((value) => { resolved = true; return value; });
  await waitFor(() => posted.length === 1);
  const select = slackAction(posted[0], "pipa_select_");
  const submit = slackAction(posted[0], "pipa_submit_");
  const event = (action, value = action.value) => ({ actionId: action.action_id, value, threadId: thread.id, user: { userId: "U1" } });
  await interactions.onAction(event(select, select.options[0].value));
  await interactions.onAction(event(submit));
  await waitFor(() => updated.length > 0);
  assert.equal(attempts, 1);
  assert.equal(resolved, false);
  assert.match(JSON.stringify(updated), /rejected/iu);
  const retry = interactions.onAction(event(submit));
  await waitFor(() => attempts === 2);
  await interactions.onAction(event(submit));
  assert.equal(attempts, 2, "double clicks must not submit twice");
  assert.equal(resolved, false);
  acceptance.resolve();
  await retry;
  assert.deepEqual(await result, { type: "answer", answers: [["X"]] });
  assert.equal(posted.length, 1);
});

test("native external settlement and queued cancellation make stale Slack controls inert", async () => {
  const posted = [], deleted = [];
  const thread = slackInteractionThread({ posted, deleted });
  const interactions = createPendingInteractions();
  const external = Promise.withResolvers();
  const controller = new AbortController();
  let submissions = 0;
  const request = { type: "permission", sessionId: "ses_child", request: { id: "per_native", action: "read", resources: ["test"] }, signal: AbortSignal.timeout(5000), submit: async () => { submissions++; } };
  const first = interactions.onInteraction({ thread }, { ...request, settled: external.promise });
  await waitFor(() => posted.length === 1);
  const queued = interactions.onInteraction({ thread }, { ...request, request: { ...request.request, id: "queued" }, signal: controller.signal });
  const cancelled = assert.rejects(queued, /cancel queued/u);
  controller.abort(new Error("cancel queued"));
  const allow = slackAction(posted[0], "pipa_permission_once_");
  external.resolve();
  assert.deepEqual(await first, { type: "cancelled" });
  await cancelled;
  await interactions.onAction({ actionId: allow.action_id, value: allow.value, threadId: thread.id, user: { userId: "U1" } });
  assert.equal(posted.length, 1, "cancelled queued cards must never be posted");
  assert.equal(deleted.length, 1);
  assert.equal(submissions, 0);
});

test("native submission still checks current routine authorization and exact thread", async () => {
  const posted = [];
  const thread = slackInteractionThread({ posted });
  const interactions = createPendingInteractions();
  let allowed = ["U1"], authorized = true, submissions = 0;
  const result = interactions.onInteraction({ thread, loadAllowedUserIds: async () => allowed, authorize: async () => { if (!authorized) throw new Error("revoked"); } }, {
    type: "permission", sessionId: "ses_child", request: { id: "per_native", action: "read", resources: ["test"] }, signal: AbortSignal.timeout(5000), submit: async () => { submissions++; },
  });
  await waitFor(() => posted.length === 1);
  const allow = slackAction(posted[0], "pipa_permission_once_");
  const click = (threadId = thread.id, userId = "U1") => interactions.onAction({ actionId: allow.action_id, value: allow.value, threadId, user: { userId } });
  await click("slack:C1:wrong");
  await click(thread.id, "U2");
  allowed = ["U2"];
  await click();
  authorized = false;
  await click(thread.id, "U2");
  assert.equal(submissions, 0);
  authorized = true;
  await click(thread.id, "U2");
  assert.deepEqual(await result, { type: "reply", reply: "once" });
  assert.equal(submissions, 1);
});

test("routine interactions and results target an exact channel or existing thread", async () => {
  for (const destination of [
    { channelId: "C1" },
    { channelId: "C1", threadTs: "123.456" },
  ]) {
    const posted = [];
    const results = [];
    const target = slackInteractionThread({ id: slackDestinationId(destination), posted });
    target.post = async (payload) => results.push({ id: target.id, payload });
    const interactions = createPendingInteractions();

    const question = interactions.onInteraction({ thread: target }, {
      type: "question",
      sessionId: "ses_question",
      request: { id: "req_1", questions: [{ header: "Q", question: "Pick", options: [{ label: "X" }] }] },
      signal: AbortSignal.timeout(5000),
    });
    await waitFor(() => posted.length === 1);
    const actionThreadId = destination.threadTs ? target.id : `${target.id}1.0`;
    const radio = posted[0].blocks.find((block) => block.type === "actions").elements[0];
    await interactions.onAction({ actionId: radio.action_id, value: radio.options[0].value, user: { userId: "U1" }, threadId: actionThreadId });
    const submit = slackAction(posted[0], "pipa_submit_");
    await interactions.onAction({ actionId: submit.action_id, value: submit.value, user: { userId: "U1" }, threadId: actionThreadId });
    assert.deepEqual(await question, { type: "answer", answers: [["X"]] });

    const permission = interactions.onInteraction({ thread: target }, {
      type: "permission",
      sessionId: "ses_permission",
      request: { id: "perm_1", permission: "read", patterns: ["file.txt"] },
      signal: AbortSignal.timeout(5000),
    });
    await waitFor(() => posted.length === 2);
    const permissionThreadId = destination.threadTs ? target.id : `${target.id}2.0`;
    const allow = slackAction(posted[1], "pipa_permission_once_");
    await interactions.onAction({ actionId: allow.action_id, value: allow.value, user: { userId: "U1" }, threadId: permissionThreadId });
    assert.deepEqual(await permission, { type: "reply", reply: "once" });

    await postResult(target, { text: "complete" });
    assert.deepEqual(posted.map(({ channel, thread_ts }) => ({ channel, thread_ts })), [
      { channel: "C1", thread_ts: destination.threadTs },
      { channel: "C1", thread_ts: destination.threadTs },
    ]);
    assert.deepEqual(results, [{ id: slackDestinationId(destination), payload: { markdown: "complete" } }]);
  }
});

test("routine interaction callbacks reload responder authorization", async () => {
  const posted = [];
  const target = slackInteractionThread({ id: "slack:C1:", posted });
  let allowedUserIds = ["U1"];
  const interactions = createPendingInteractions();
  const loadAllowedUserIds = async () => allowedUserIds;

  let permissionDecision;
  const permission = interactions.onInteraction({ thread: target, loadAllowedUserIds }, {
    type: "permission",
    sessionId: "ses_permission",
    request: { id: "perm_1", permission: "read", patterns: ["file.txt"] },
    signal: AbortSignal.timeout(5000),
  }).then((value) => permissionDecision = value);
  await waitFor(() => posted.length === 1);
  const allow = slackAction(posted[0], "pipa_permission_once_");
  allowedUserIds = ["U2"];
  await interactions.onAction({ actionId: allow.action_id, value: allow.value, user: { userId: "U1" }, threadId: "slack:C1:1.0" });
  assert.equal(permissionDecision, undefined);
  await interactions.onAction({ actionId: allow.action_id, value: allow.value, user: { userId: "U2" }, threadId: "slack:C1:1.0" });
  await permission;

  let answerDecision;
  const answer = interactions.onInteraction({ thread: target, loadAllowedUserIds }, {
    type: "question",
    sessionId: "ses_question",
    request: { id: "req_1", header: "Name", question: "Name?", custom: true },
    signal: AbortSignal.timeout(5000),
  }).then((value) => answerDecision = value);
  await waitFor(() => posted.length === 2);
  const custom = slackAction(posted[1], "pipa_custom_");
  let modal;
  await interactions.onAction({ actionId: custom.action_id, value: custom.value, threadId: "slack:C1:2.0", user: { userId: "U2" }, openModal: async value => { modal = value; } });
  allowedUserIds = ["U1"];
  const relatedThread = { id: "slack:C1:2.0" };
  await interactions.onCustomAnswer({ privateMetadata: modal.privateMetadata, values: { answer: "Wrong" }, user: { userId: "U2" }, relatedThread });
  assert.equal(answerDecision, undefined);
  await interactions.onCustomAnswer({ privateMetadata: modal.privateMetadata, values: { answer: "Orbit" }, user: { userId: "U1" }, relatedThread });
  await answer;
  assert.deepEqual(answerDecision, { type: "answer", answers: [["Orbit"]] });
});

test("routine interactions reauthorize before posting and accepting responses", async () => {
  const posted = [];
  const deleted = [];
  const target = slackInteractionThread({ posted, deleted });
  const interactions = createPendingInteractions();
  const request = {
    type: "permission",
    sessionId: "ses_permission",
    request: { id: "perm_1", permission: "read", patterns: ["file.txt"] },
    signal: AbortSignal.timeout(5000),
  };
  await assert.rejects(interactions.onInteraction({ thread: target, authorize: async () => { throw new Error("denied"); } }, request), /denied/u);
  assert.deepEqual(posted, []);

  let authorized = true;
  let decision;
  const pending = interactions.onInteraction({
    thread: target,
    authorize: async () => { if (!authorized) throw new Error("denied"); },
  }, request).then((value) => decision = value);
  await waitFor(() => posted.length === 1);
  authorized = false;
  const allow = slackAction(posted[0], "pipa_permission_once_");
  await interactions.onAction({ actionId: allow.action_id, value: allow.value, user: { userId: "U1" }, thread: { id: "slack:C999:9.0" } });
  assert.equal(decision, undefined);
  await interactions.onAction({ actionId: allow.action_id, value: allow.value, user: { userId: "U1" }, thread: target });
  assert.equal(decision, undefined);
  await interactions.close();
  await pending;
  assert.equal(deleted.length, 1);
});

test("aborting an interaction removes its Slack card", async () => {
  const posted = [];
  const deleted = [];
  const target = slackInteractionThread({ posted, deleted });
  const interactions = createPendingInteractions();
  const controller = new AbortController();
  const pending = interactions.onInteraction({ thread: target }, {
    type: "question",
    sessionId: "ses_question",
    request: { id: "req_1", header: "Name", question: "Name?", custom: true },
    signal: controller.signal,
  });
  await waitFor(() => posted.length === 1);
  controller.abort(new Error("stopped"));
  await assert.rejects(pending, /stopped/u);
  assert.equal(deleted.length, 1);
});

test("mentionOnly ignores subscribed messages that do not mention the bot", async () => {
  const handlers = {};
  const posts = [];
  const calls = [];
  const app = await startPipa({
    chat: {
      onNewMention(handler) { handlers.mention = handler; },
      onSubscribedMessage(handler) { handlers.subscribed = handler; },
      async initialize() {},
      async shutdown() {},
    },
    executor: { runTurn: async ({ prompt }) => { calls.push(prompt); return { text: prompt, sessionId: "ses_1" }; }, stopAll() {} },
    checkSlackToken: async () => ({ ok: true }),
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work", mentionOnly: true },
  });
  const thread = {
    id: "slack:C1:1.0",
    adapter: { addReaction: async () => undefined, removeReaction: async () => undefined },
    channel: { isDM: false, channelVisibility: "private" },
    subscribe: async () => undefined,
    post: async (text) => posts.push(text),
  };
  const author = { userId: "U1" };

  await handlers.mention(thread, { id: "1", text: "@U1 start", author, raw: {} });
  await waitFor(() => posts.length === 1);
  await handlers.subscribed(thread, { id: "2", text: "just chatting", author, raw: {} });
  await handlers.subscribed(thread, { id: "3", text: "<@U1> follow up", author, raw: {}, isMention: true });
  await waitFor(() => posts.length === 2);

  assert.deepEqual(calls, ["start", "follow up"]);
  assert.deepEqual(posts, [{ markdown: "start" }, { markdown: "follow up" }]);
  await app.shutdown();
});

function slackInteractionThread({ id = "slack:C1:1.0", posted = [], updated = [], deleted = [] } = {}) {
  return {
    id,
    adapter: { webClient: { chat: {
      postMessage: async (message) => { posted.push(message); return { ts: `${posted.length}.0` }; },
      update: async (message) => { updated.push(message); },
      delete: async (message) => { deleted.push(message); },
    } } },
    channel: { isDM: false, channelVisibility: "private" },
    subscribe: async () => undefined,
    post: async () => undefined,
  };
}

function slackAction(message, prefix) {
  return message.blocks.flatMap((block) => block.elements ?? []).find((element) => element.action_id?.startsWith(prefix));
}

function startInteractionPipa(chat, executor, config = {}) {
  return startPipa({
    chat,
    executor,
    checkSlackToken: async () => ({ ok: true }),
    config: { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: "/work", ...config },
    sessionStore: { keys: () => [], get: () => null, set: async () => undefined },
  });
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Timed out waiting for test condition.");
}

test("local task review shares native form and permission settlement with Slack", async () => {
  const posted = [], updated = [];
  const thread = slackInteractionThread({ posted, updated });
  let task = { id: "task-1", status: "Running", sessionId: "ses_task" };
  const controls = createPendingInteractions(["U1"], async () => [task]);
  let permitted = true, rejectNative = true;
  const nativeReceipt = Promise.withResolvers();
  const nativeEntered = Promise.withResolvers();
  const context = { thread, authorize: async () => { if (!permitted) throw new Error("revoked"); } };
  const decisions = [];
  const request = { id: "frm_task", sessionID: "ses_task", title: "Setup", fields: [{ key: "count", type: "integer", required: true }] };
  const signal = AbortSignal.timeout(5000);
  const form = controls.onInteraction(context, { type: "form", sessionId: "ses_task", request, signal,
    submit: async (value, authorize) => { assert.equal(await authorize(), true); if (rejectNative) { nativeEntered.resolve(); await nativeReceipt.promise; throw new Error("native rejection"); } decisions.push(value); } });
  await waitFor(() => posted.length === 1);
  assert.deepEqual(await controls.taskReview.list(), [{ taskId: task.id, type: "form", sessionId: task.sessionId, request }]);
  const payload = { type: "form", sessionId: task.sessionId, requestId: request.id, decision: { type: "answer", answer: { count: 3 } } };
  await assert.rejects(controls.taskReview.reply(task.id, { ...payload, requestId: "other" }), /no longer pending/u);
  task = { ...task, status: "Done" };
  assert.deepEqual(await controls.taskReview.list(), []);
  await assert.rejects(controls.taskReview.reply(task.id, payload), /no longer pending/u);
  task = { ...task, status: "Review" };
  permitted = false;
  await assert.rejects(controls.taskReview.reply(task.id, payload), /no longer pending/u);
  permitted = true;
  const rejected = assert.rejects(controls.taskReview.reply(task.id, payload), /rejected/u);
  await nativeEntered.promise;
  assert.deepEqual(await controls.taskReview.list(), [{ taskId: task.id, type: "form", sessionId: task.sessionId, request, busy: true }]);
  await assert.rejects(controls.taskReview.reply(task.id, payload), /no longer pending/u);
  nativeReceipt.resolve();
  await rejected;
  assert.equal((await controls.taskReview.list()).length, 1);
  rejectNative = false;
  await controls.taskReview.reply(task.id, payload);
  assert.deepEqual(await form, payload.decision);
  assert.deepEqual(decisions, [payload.decision]);
  assert.match(JSON.stringify(updated), /Form submitted/u);
  await assert.rejects(controls.taskReview.reply(task.id, payload), /no longer pending/u);
  const permission = controls.onInteraction(context, { type: "permission", sessionId: task.sessionId, signal,
    request: { id: "per_task", action: "read", resources: ["test"] },
    submit: async (value, authorize) => { assert.equal(await authorize(), true); decisions.push(value); } });
  await waitFor(() => posted.length === 2);
  const allow = slackAction(posted[1], "pipa_permission_once_");
  await controls.taskReview.reply(task.id, { type: "permission", sessionId: task.sessionId, requestId: "per_task", decision: { type: "reject" } });
  assert.deepEqual(await permission, { type: "reject" });
  await controls.onAction({ actionId: allow.action_id, value: allow.value, threadId: thread.id, user: { userId: "U1" } });
  assert.deepEqual(decisions, [payload.decision, { type: "reject" }]);
  assert.deepEqual(await controls.taskReview.list(), []);
  const external = Promise.withResolvers();
  const expired = controls.onInteraction(context, { type: "form", sessionId: task.sessionId, request, signal, settled: external.promise,
    submit: async () => { assert.fail("Externally settled request must not be submitted"); } });
  await waitFor(() => posted.length === 3);
  external.resolve();
  assert.deepEqual(await expired, { type: "cancelled" });
  assert.deepEqual(await controls.taskReview.list(), []);
  await assert.rejects(controls.taskReview.reply(task.id, payload), /no longer pending/u);
  const dismiss = controls.onInteraction(context, { type: "form", sessionId: task.sessionId, request, signal,
    submit: async value => { assert.deepEqual(value, { type: "stop" }); } });
  await waitFor(() => posted.length === 4);
  await controls.taskReview.reply(task.id, { ...payload, decision: { type: "reject" } });
  assert.deepEqual(await dismiss, { type: "stop" });
  assert.match(JSON.stringify(updated.at(-1)), /Dismissed\./u);
});

test("task review omits ambiguous claims and settles queued and in-flight Slack cards", async () => {
  const posted = [], updated = [];
  const thread = slackInteractionThread({ posted, updated });
  const postedReceipt = Promise.withResolvers();
  thread.adapter.webClient.chat.postMessage = async message => {
    posted.push(message);
    return postedReceipt.promise;
  };
  const task = { id: "task-1", status: "Running", sessionId: "ses_task" };
  const anotherTask = { ...task, id: "task-2", status: "Review" };
  let tasks = [task];
  const controls = createPendingInteractions(["U1"], async () => tasks);
  const decisions = [];
  const signal = AbortSignal.timeout(5000);
  const context = { thread, authorize: async () => {} };
  let ambiguousDuringSubmit = false;
  const submit = async (value, authorize) => {
    if (ambiguousDuringSubmit) tasks = [task, anotherTask];
    if (authorize && !await authorize()) return false;
    decisions.push(value);
  };
  const first = controls.onInteraction(context, { type: "permission", sessionId: task.sessionId, signal,
    request: { id: "per_task", action: "read", resources: ["test"] }, submit });
  await waitFor(() => posted.length === 1);
  const second = controls.onInteraction(context, { type: "form", sessionId: task.sessionId, signal,
    request: { id: "frm_task", title: "Setup", fields: [{ key: "count", type: "integer" }] }, submit });
  const permission = { type: "permission", sessionId: task.sessionId, requestId: "per_task", decision: { type: "reply", reply: "once" } };
  const form = { type: "form", sessionId: task.sessionId, requestId: "frm_task", decision: { type: "answer", answer: { count: 3 } } };
  assert.deepEqual((await controls.taskReview.list()).map(item => item.request.id), ["per_task", "frm_task"]);
  tasks = [task, anotherTask];
  assert.deepEqual(await controls.taskReview.list(), []);
  await assert.rejects(controls.taskReview.reply(task.id, permission), /no longer pending/u);
  await assert.rejects(controls.taskReview.reply(anotherTask.id, form), /no longer pending/u);
  assert.deepEqual(decisions, []);
  tasks = [task];
  ambiguousDuringSubmit = true;
  await assert.rejects(controls.taskReview.reply(task.id, form), /no longer pending/u);
  assert.deepEqual(decisions, []);
  ambiguousDuringSubmit = false;
  tasks = [task, { ...anotherTask, status: "Done" }];
  await controls.taskReview.reply(task.id, form);
  assert.deepEqual(await second, form.decision);
  assert.equal(posted.length, 1, "a settled queued request must not post a Slack card");
  await controls.taskReview.reply(task.id, permission);
  assert.deepEqual(await controls.taskReview.list(), []);
  postedReceipt.resolve({ ts: "2.0" });
  assert.deepEqual(await first, permission.decision);
  assert.equal(updated.length, 1, "the in-flight Slack card must be settled after posting");
  const allow = slackAction(posted[0], "pipa_permission_once_");
  await controls.onAction({ actionId: allow.action_id, value: allow.value, threadId: thread.id, user: { userId: "U1" } });
  assert.deepEqual(decisions, [form.decision, permission.decision]);
  assert.equal(posted.length, 1);
  tasks = [task, anotherTask];
  const slackOnly = controls.onInteraction(context, { type: "permission", sessionId: task.sessionId, signal,
    request: { id: "per_slack", action: "read", resources: ["test"] }, submit });
  await waitFor(() => posted.length === 2);
  assert.deepEqual(await controls.taskReview.list(), []);
  const slackAllow = slackAction(posted[1], "pipa_permission_once_");
  await controls.onAction({ actionId: slackAllow.action_id, value: slackAllow.value, threadId: thread.id, user: { userId: "U1" } });
  assert.deepEqual(await slackOnly, permission.decision);
  assert.deepEqual(decisions, [form.decision, permission.decision, permission.decision]);
});

test("owner task view projects concrete authorized mappings and signed authors without rewriting task records", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-task-links-"));
  const paths = pipaPaths(home);
  const config = { botName: "Pipa", workingDirectory: home, allowedSlackChannelIds: ["C1"] };
  const mappings = new Map([["slack:C1:123.456", "ses_agent"], ["slack:C1:", "ses_unmapped"]]);
  const { taskSigningKey, createTaskService } = await import("../src/task-service.mjs");
  const keyFile = path.join(paths.directory, "task-key.json");
  const app = await startPipa({ paths, config, loadCurrentConfig: async () => config,
    chat: { onNewMention() {}, onSubscribedMessage() {}, async initialize() {}, async shutdown() {}, thread: id => slackInteractionThread({ id }) },
    executor: { stopAll() {} }, checkSlackToken: async () => ({ url: "https://example.slack.com/" }),
    sessionStore: { keys: () => [...mappings.keys()], get: id => mappings.get(id), set: async (id, value) => mappings.set(id, value) },
  });
  t.after(async () => { await app.shutdown(); await rm(home, { recursive: true, force: true }); });
  const { reference } = createTaskService({}, await taskSigningKey(keyFile));
  const owner = { actor: "owner" };
  const agent = { ...owner, runRef: reference("ses_agent") };
  await app.task({ action: "add", input: { title: "Mapped", status: "Ready" } }, owner);
  await app.task({ action: "claim", id: 1 }, agent);
  await app.task({ action: "comment", id: 1, input: { text: "See https://example.com/a and https://example.com/b" } }, agent);
  await app.task({ action: "comment", id: 1, input: { text: "Owner" } }, owner);
  await app.task({ action: "edit", id: 1, input: { status: "Done" } }, agent);
  await app.task({ action: "add", input: { title: "Unmapped", status: "Ready", source: "https://example.slack.com/archives/C1/p123456", resultLinks: ["https://example.com/legacy"] } }, owner);
  await app.task({ action: "claim", id: 2 }, { ...owner, runRef: reference("ses_unmapped") });
  await app.task({ action: "edit", id: 2, input: { status: "Done" } }, owner);
  const raw = await app.task({ action: "show", id: 1 }, owner);
  const [view, unmapped] = await app.listTaskView();
  assert.equal(unmapped.slackThreadUrl, undefined);
  assert.deepEqual(unmapped.comments, []);
  assert.deepEqual(unmapped.resultLinks, ["https://example.com/legacy"]);
  assert.equal(view.slackThreadUrl, "https://example.slack.com/archives/C1/p123456");
  assert.deepEqual(view.comments, [{ ...raw.comments[0], displayAuthor: "Pipa" }, raw.comments[1]]);
  assert.equal(raw.slackThreadKey, undefined);
  mappings.set("slack:C1:999.0", "ses_agent");
  assert.equal((await app.listTaskView())[0].slackThreadUrl, undefined);
  mappings.delete("slack:C1:999.0");
  config.allowedSlackChannelIds = ["C2"];
  assert.equal((await app.listTaskView())[0].slackThreadUrl, undefined);
  config.allowedSlackChannelIds = [];
  assert.equal((await app.listTaskView())[0].slackThreadUrl, view.slackThreadUrl);
  assert.deepEqual(await app.task({ action: "show", id: 1 }, owner), raw);
});

for (const threadTs of [null, "9.0"]) test(`routine task thread receipt remains truthful before and after settlement (${threadTs ? "thread" : "channel"})`, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-task-routine-link-"));
  const paths = pipaPaths(home);
  const config = { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: home, allowedSlackChannelIds: ["C1"], allowedSlackUserIds: ["U1"] };
  const routine = normalizeRoutine({ id: "scheduled", prompt: "work", schedule: { type: "once", at: "2026-08-29T13:00:00Z" }, timezone: "UTC", destination: { channelId: "C1", threadTs } }, "2026-08-29T12:00:00Z");
  await writePrivateJson(paths.config, config);
  await writePrivateJson(paths.routines, { version: 1, routines: [routine] });
  const cards = [], updated = [];
  const mappings = new Map(threadTs ? [[`slack:C1:${threadTs}`, "ses_previous"]] : []);
  const thread = slackInteractionThread({ id: `slack:C1:${threadTs ?? ""}`, posted: cards, updated });
  thread.post = async () => ({ id: "2.0" });
  const started = Promise.withResolvers(), result = Promise.withResolvers();
  let execute;
  const app = await startPipa({ paths, config, routinesEnabled: true,
    createRoutineScheduler(options) { execute = options.execute; return { start() {}, stop() {}, async drain() {} }; },
    chat: { onNewMention() {}, onSubscribedMessage() {}, thread: id => id === thread.id ? thread : slackInteractionThread({ id }), async initialize() {}, async shutdown() {} },
    checkSlackToken: async () => ({ url: "https://example.slack.com/" }),
    sessionStore: { keys: () => [...mappings.keys()], get: id => mappings.get(id), set: async (id, value) => mappings.set(id, value) },
    executor: { stopAll() {}, async runTurn(input) { await input.onSession("ses_routine"); started.resolve(input); return result.promise; } },
  });
  t.after(async () => { result.resolve({ sessionId: "ses_routine", text: "done" }); await app.shutdown(); await rm(home, { recursive: true, force: true }); });
  const { taskSigningKey, createTaskService } = await import("../src/task-service.mjs");
  const { reference } = createTaskService({}, await taskSigningKey(path.join(paths.directory, "task-key.json")));
  const owner = { actor: "owner" };
  const agent = { ...owner, runRef: reference("ses_routine") };
  await app.task({ action: "add", input: { title: "Routine", status: "Ready" } }, owner);
  await app.task({ action: "claim", id: 1 }, agent);
  if (threadTs) {
    await app.task({ action: "add", input: { title: "Previous", status: "Ready" } }, owner);
    await app.task({ action: "claim", id: 2 }, { ...owner, runRef: reference("ses_previous") });
    await app.task({ action: "edit", id: 2, input: { status: "Done" } }, owner);
  }
  assert.equal((await app.listTaskView())[0].slackThreadUrl, undefined);
  const controller = new AbortController();
  const run = execute(routine, { signal: controller.signal, abort: reason => controller.abort(reason) });
  const input = await started.promise;
  const posted = input.onInteraction({ type: "permission", sessionId: "ses_routine", request: { id: "per_test", permission: "read", patterns: ["file"] }, signal: controller.signal, submit: async () => true });
  const prefix = "https://example.slack.com/archives/C1/p";
  await waitFor(async () => (await app.listTaskView())[0].slackThreadUrl === prefix + (threadTs ? "90" : "10"));
  const { createTaskStore } = await import("../src/tasks.mjs");
  const persisted = createTaskStore(path.join(paths.directory, "tasks.json"));
  const before = await persisted.list();
  await app.taskReview.reply(1, { type: "permission", sessionId: "ses_routine", requestId: "per_test", decision: { type: "reply", reply: "once" } });
  await posted;
  assert.equal(updated.length, 1);
  assert.deepEqual(await app.taskReview.list(), []);
  assert.deepEqual(await persisted.list(), before);
  await app.task({ action: "edit", id: 1, input: { status: "Done" } }, agent);
  result.resolve({ sessionId: "ses_routine", text: "done" });
  assert.equal((await run).status, "succeeded");
  const tasks = await app.listTaskView();
  assert.equal(tasks[0].slackThreadUrl, prefix + (threadTs ? "90" : "20"));
  if (threadTs) assert.equal(tasks[1].slackThreadUrl, prefix + "90");
});

test("overlapping routine result bindings retain each displaced task independently of other threads", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-task-rebind-"));
  const paths = pipaPaths(home);
  const config = { botName: "Pipa", slackAppToken: "xapp-test", slackBotToken: "xoxb-test", workingDirectory: home, allowedSlackChannelIds: ["C1", "C2"] };
  const routines = ["middle", "latest", "other"].map(id => normalizeRoutine({ id, prompt: id,
    schedule: { type: "once", at: "2026-08-29T13:00:00Z" }, timezone: "UTC", destination: { channelId: id === "other" ? "C2" : "C1", threadTs: "9.0" } }, "2026-08-29T12:00:00Z"));
  await writePrivateJson(paths.config, config);
  await writePrivateJson(paths.routines, { version: 1, routines });
  const key = "slack:C1:9.0", otherKey = "slack:C2:9.0";
  const mappings = new Map([[key, "ses_original"], [otherKey, "ses_otheroriginal"]]);
  const retained = Promise.withResolvers(), release = Promise.withResolvers();
  const posts = [], retired = [];
  let execute, configReads = 0;
  const app = await startPipa({ paths, config, routinesEnabled: true,
    async loadCurrentConfig() {
      if (++configReads === 1) { retained.resolve(); await release.promise; }
      return config;
    },
    createRoutineScheduler(options) { execute = options.execute; return { start() {}, stop() {}, async drain() {} }; },
    chat: { onNewMention() {}, onSubscribedMessage() {}, thread: id => ({ ...slackInteractionThread({ id }), post: async message => { posts.push(message.markdown); return { id: "10.0" }; } }), async initialize() {}, async shutdown() {} },
    checkSlackToken: async () => ({ url: "https://example.slack.com/" }),
    sessionStore: { keys: () => [...mappings.keys()], get: id => mappings.get(id), set: async (id, value) => mappings.set(id, value) },
    executor: { capabilities: { backgroundResponses: true }, stopAll() {}, async retireRoutineObserver(id) { retired.push(id); },
      async runTurn(input) { const sessionId = `ses_${input.prompt}`; await input.onSession(sessionId); return { sessionId, text: input.prompt }; } },
  });
  const runs = [];
  t.after(async () => { release.resolve(); await Promise.allSettled(runs); await app.shutdown(); await rm(home, { recursive: true, force: true }); });
  const { taskSigningKey, createTaskService } = await import("../src/task-service.mjs");
  const { reference } = createTaskService({}, await taskSigningKey(path.join(paths.directory, "task-key.json")));
  const owner = { actor: "owner" };
  for (const session of ["original", "middle", "latest", "otheroriginal", "other"]) {
    const task = await app.task({ action: "add", input: { title: session, status: "Ready" } }, owner);
    await app.task({ action: "claim", id: task.id }, { ...owner, runRef: reference(`ses_${session}`) });
    await app.task({ action: "edit", id: task.id, input: { status: "Done" } }, owner);
  }
  const run = routine => {
    const controller = new AbortController();
    const result = execute(routine, { signal: controller.signal, abort: reason => controller.abort(reason) });
    runs.push(result);
    return result;
  };
  run(routines[0]);
  await retained.promise;
  run(routines[1]);
  await waitFor(() => posts.includes("latest"));
  // A different destination can finish while the first destination is waiting.
  run(routines[2]);
  await waitFor(() => mappings.get(otherKey) === "ses_other");
  release.resolve();
  assert.deepEqual((await Promise.all(runs)).map(outcome => outcome.status), ["succeeded", "succeeded", "succeeded"]);
  assert.equal(mappings.get(key), "ses_latest");
  assert.deepEqual(retired.sort(), ["ses_middle", "ses_original", "ses_otheroriginal"]);
  assert.deepEqual((await app.listTaskView()).map(task => task.slackThreadUrl), [
    ...Array(3).fill("https://example.slack.com/archives/C1/p90"), ...Array(2).fill("https://example.slack.com/archives/C2/p90"),
  ]);
});
