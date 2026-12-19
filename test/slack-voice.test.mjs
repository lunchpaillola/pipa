import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { startPipa } from "../src/app.mjs";
import { createVoiceTranscriber } from "../src/slack-voice.mjs";
import { pipaPaths } from "../src/state.mjs";

const invalidOverride = "Set PIPA_WHISPER_MODEL to the absolute path of a readable, trusted Whisper checkpoint, or unset it to use Pipa’s default model.";
const sha = "ed3a0b6b1c0edf879ad9b11b1af5a0e6ab5db9205f891f668f8b0e6c6326e34e";

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function temporaryHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "pipa-voice-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function fakeTools(t, home) {
  const bin = path.join(home, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "ffmpeg"), "#!/bin/sh\n/bin/cp input.audio voice.wav\n", { mode: 0o700 });
  await writeFile(path.join(bin, "whisper"), '#!/bin/sh\n[ "$1" = voice.wav ] && [ "$2" = --model ] && [ -f "$3" ] && /bin/cp "$1" voice.txt\n', { mode: 0o700 });
  setEnv(t, "PATH", bin);
  return bin;
}

test("Slack shows fixed guidance for an invalid Whisper override and never submits the clip", { timeout: 5_000 }, async (t) => {
  const home = await temporaryHome(t);
  setEnv(t, "PIPA_WHISPER_MODEL", path.join(home, "private-missing-model.pt"));
  const reply = Promise.withResolvers();
  let onMessage;
  let submitted = false;
  const config = { botName: "Pipa", workingDirectory: home, allowedSlackChannelIds: ["C1"], allowedSlackUserIds: ["U1"] };
  const app = await startPipa({
    paths: pipaPaths(home),
    config,
    loadCurrentConfig: async () => config,
    checkSlackToken: async () => ({ ok: true }),
    chat: {
      onSlashCommand() {},
      onNewMention() {},
      onSubscribedMessage(handler) { onMessage = handler; },
      async initialize() {},
      async shutdown() {},
    },
    executor: {
      async runTurn() { submitted = true; return { text: "Unexpected" }; },
      stopAll() {},
    },
  });
  try {
    const thread = { id: "slack:C1:1.0", adapter: { async addReaction() {}, async removeReaction() {} }, post: reply.resolve };
    onMessage(thread, {
      id: "2.0", text: "", author: { userId: "U1" },
      attachments: [{ fetchData: async () => Buffer.from("clip") }],
      raw: { ts: "2.0", thread_ts: "1.0", subtype: "file_share", files: [{ subtype: "slack_audio" }] },
    });
    assert.equal(await reply.promise, `Pipa failed: ${invalidOverride}`);
    assert.equal(submitted, false);
  } finally {
    await app.shutdown();
  }
});

test("a trusted override and an already committed profile cache both transcribe without a fetch or notice", {
  skip: process.platform === "win32",
}, async (t) => {
  const home = await temporaryHome(t);
  const bin = await fakeTools(t, home);
  const profile = pipaPaths(home).directory;
  const cache = path.join(profile, "cache", "whisper");
  const override = path.join(home, "trusted checkpoint.pt");
  const forbidden = () => assert.fail("Unexpected model fetch or notice");
  const voice = createVoiceTranscriber(profile, forbidden);
  const signal = new AbortController().signal;
  await writeFile(override, "fake trusted checkpoint");
  setEnv(t, "PIPA_WHISPER_MODEL", override);
  assert.equal(await voice.transcribe(Buffer.from(" Override clip "), signal, forbidden), "Override clip");
  delete process.env.PIPA_WHISPER_MODEL;
  await mkdir(cache, { recursive: true, mode: 0o700 });
  await writeFile(path.join(cache, `base-${sha}.pt`), "fake committed checkpoint", { mode: 0o600 });
  assert.equal(await voice.transcribe(Buffer.from(" Warm clip "), signal, forbidden), "Warm clip");
  await rm(path.join(bin, "whisper"));
  await assert.rejects(voice.transcribe(Buffer.from("clip"), signal, forbidden), {
    message: "Make the OpenAI Whisper CLI (whisper) available on the Pipa host’s PATH, then resend the voice note or send it as text.",
  });
  await rm(path.join(bin, "ffmpeg"));
  await assert.rejects(voice.transcribe(Buffer.from("clip"), signal, forbidden), {
    message: "Make ffmpeg available on the Pipa host’s PATH, then resend the voice note or send it as text.",
  });
});

test("cold setup waits for the heads-up, shares a download through turn replacement, and cleans failed or aborted streams", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (t) => {
  const home = await temporaryHome(t);
  await fakeTools(t, home);
  setEnv(t, "PIPA_WHISPER_MODEL", undefined);
  const profile = pipaPaths(home).directory;
  const cache = path.join(profile, "cache", "whisper");
  const noticeStarted = Promise.withResolvers();
  const noticePosted = Promise.withResolvers();
  const fetchStarted = Promise.withResolvers();
  const response = Promise.withResolvers();
  const retryStarted = Promise.withResolvers();
  let fetches = 0;
  const voice = createVoiceTranscriber(profile, async (url, { signal }) => {
    assert.equal(url, `https://openaipublic.azureedge.net/main/whisper/models/${sha}/base.pt`);
    if (++fetches === 1) {
      fetchStarted.resolve();
      return response.promise;
    }
    retryStarted.resolve(signal);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from("partial")); },
    }));
  });
  t.after(() => { voice.stop(); });
  const first = new AbortController();
  const second = new AbortController();
  const clip = Buffer.from("clip");
  const replaced = new Error("turn replaced");
  const firstResult = assert.rejects(voice.transcribe(clip, first.signal, async () => {
    noticeStarted.resolve();
    await noticePosted.promise;
  }), replaced);
  await noticeStarted.promise;
  assert.equal(fetches, 0);
  const secondResult = assert.rejects(voice.transcribe(clip, second.signal, () => assert.fail("Duplicate notice")),
    /couldn’t set up its Whisper model/u);
  while (!getEventListeners(second.signal, "abort").length) await setImmediate(undefined, { signal: t.signal });
  first.abort(replaced);
  await firstResult;
  noticePosted.resolve();
  await fetchStarted.promise;
  const [scratch] = await readdir(cache);
  assert.equal((await stat(path.join(cache, scratch))).mode & 0o777, 0o700);
  response.resolve(new Response("bad checksum"));
  await secondResult;
  assert.equal(fetches, 1);
  assert.deepEqual(await readdir(cache), []);

  const retry = assert.rejects(voice.transcribe(clip, second.signal, async () => {}), /couldn’t set up its Whisper model/u);
  const setupSignal = await retryStarted.promise;
  voice.stop();
  await retry;
  await voice.drain();
  assert.equal(setupSignal.aborted, true);
  assert.equal(fetches, 2);
  assert.deepEqual(await readdir(cache), []);
});

test("shutdown cancels model setup promptly but drains the pending Slack notice", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (t) => {
  const home = await temporaryHome(t);
  await fakeTools(t, home);
  setEnv(t, "PIPA_WHISPER_MODEL", undefined);
  let fetched = false;
  const voice = createVoiceTranscriber(pipaPaths(home).directory, async () => {
    fetched = true;
    throw new Error("Unexpected model fetch");
  });
  const started = Promise.withResolvers();
  const notice = Promise.withResolvers();
  const turn = assert.rejects(voice.transcribe(Buffer.from("clip"), t.signal, () => {
    started.resolve();
    return notice.promise;
  }), /couldn’t set up its Whisper model/u);
  await started.promise;
  voice.stop();
  await turn;
  let drained = false;
  const drain = voice.drain().then(() => { drained = true; });
  try {
    await setImmediate();
    assert.equal(drained, false);
  } finally {
    notice.reject(new Error("Slack did not deliver the notice"));
    await drain;
  }
  assert.equal(fetched, false);
});
