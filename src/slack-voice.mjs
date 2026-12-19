import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { abortable } from "./opencode-abort.mjs";

// The multilingual `base` entry in openai/whisper v20250625 pins the SHA-256 in the URL.
const modelSha = "ed3a0b6b1c0edf879ad9b11b1af5a0e6ab5db9205f891f668f8b0e6c6326e34e";
const modelUrl = `https://openaipublic.azureedge.net/main/whisper/models/${modelSha}/base.pt`;

export class VoiceSetupError extends Error {}

async function withScratch(signal, work) {
  signal?.throwIfAborted();
  const directory = await mkdtemp(path.join(os.tmpdir(), "pipa-voice-"));
  try {
    const result = await work(directory);
    signal?.throwIfAborted();
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function run(command, args, directory, signal) {
  signal?.throwIfAborted();
  await new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd: directory,
      env: { PATH: process.env.PATH, TMPDIR: directory },
      stdio: "ignore",
      detached,
    });
    function abort() {
      if (!child.pid) return;
      // Whisper itself launches ffmpeg; stop both before removing scratch files.
      try {
        if (detached) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") child.kill("SIGKILL");
      }
    }
    signal?.addEventListener("abort", abort, { once: true });
    child.once("error", () => {});
    child.once("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new Error(`${path.basename(command)} could not process voice audio.`));
    });
  });
}

async function voiceExecutable(command) {
  const filename = process.platform === "win32" ? `${command}.exe` : command;
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const file = path.resolve(directory, filename);
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      return file;
    } catch {}
  }
  if (command === "edge-tts") throw new VoiceSetupError("Make the edge-tts CLI (version 7.4.2) available on the Pipa host’s PATH for spoken Slack replies.");
  throw new VoiceSetupError(`Make ${command === "whisper" ? "the OpenAI Whisper CLI (whisper)" : "ffmpeg"} available on the Pipa host’s PATH, then resend the voice note or send it as text.`);
}

export function createVoiceTranscriber(profileDirectory, fetchImpl = fetch) {
  const cache = path.resolve(profileDirectory, "cache", "whisper");
  const cachedModel = path.join(cache, `base-${modelSha}.pt`);
  const shutdown = new AbortController();
  const notices = new Set();
  // Socket Mode holds the profile lock; all turns in this profile share one cache fill.
  let setup;

  async function download(beforeDownload, signal) {
    const existing = await lstat(cachedModel).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (existing?.isFile()) return cachedModel;
    if (existing) throw new Error("Invalid checkpoint cache entry.");
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const temporary = await mkdtemp(path.join(cache, ".download-"));
    try {
      const notice = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return beforeDownload(signal);
      }).finally(() => notices.delete(notice));
      notices.add(notice);
      await abortable(notice, signal);
      signal.throwIfAborted();
      const response = await fetchImpl(modelUrl, { signal, redirect: "error" });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("Checkpoint download failed.");
      }
      const hash = createHash("sha256");
      const hashBytes = new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      const file = path.join(temporary, "base.pt");
      await pipeline(response.body, hashBytes, createWriteStream(file, { mode: 0o600, flags: "wx" }), { signal });
      if (hash.digest("hex") !== modelSha) throw new Error("Checkpoint checksum mismatch.");
      signal.throwIfAborted();
      await rename(file, cachedModel);
      return cachedModel;
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  return {
    async transcribe(data, signal, beforeDownload) {
      signal.throwIfAborted();
      let model = process.env.PIPA_WHISPER_MODEL;
      if (model !== undefined) {
        try {
          if (!path.isAbsolute(model) || !(await stat(model)).isFile()) throw new Error();
          await access(model, constants.R_OK);
        } catch {
          throw new VoiceSetupError("Set PIPA_WHISPER_MODEL to the absolute path of a readable, trusted Whisper checkpoint, or unset it to use Pipa’s default model.");
        }
      }
      const ffmpeg = await voiceExecutable("ffmpeg");
      const whisper = await voiceExecutable("whisper");
      signal.throwIfAborted();
      shutdown.signal.throwIfAborted();
      if (model === undefined) {
        setup ??= download(beforeDownload, AbortSignal.any([shutdown.signal, AbortSignal.timeout(300_000)]))
          .catch(() => {
            throw new VoiceSetupError("Pipa couldn’t set up its Whisper model. Check the Pipa host’s internet access and writable cache space, then resend the voice note or send it as text.");
          })
          .finally(() => { setup = undefined; });
        model = await abortable(setup, signal);
      }
      return transcribeVoice(data, ffmpeg, whisper, model, AbortSignal.any([signal, AbortSignal.timeout(120_000)]));
    },
    stop() { shutdown.abort(); },
    async drain() {
      await setup?.catch(() => undefined);
      await Promise.allSettled(notices);
    },
  };
}

async function transcribeVoice(data, ffmpeg, whisper, model, signal) {
  return withScratch(signal, async (directory) => {
    await writeFile(path.join(directory, "input.audio"), data, { signal, mode: 0o600 });
    // Give Whisper only a normalized WAV, not untrusted media that can request other inputs.
    await run(ffmpeg, [
      "-nostdin", "-protocol_whitelist", "file",
      "-format_whitelist", "mov,ogg,matroska,wav,mp3,aac,flac",
      "-i", "input.audio", "-vn", "-ac", "1", "-ar", "16000", "voice.wav",
    ], directory, signal);
    await run(whisper, [
      "voice.wav", "--model", model, "--output_format", "txt", "--output_dir", ".",
      "--fp16", "False",
    ], directory, signal);
    const transcript = await readFile(path.join(directory, "voice.txt"), "utf8").catch(() => {
      throw new Error("Whisper did not produce a transcript.");
    });
    return transcript.trim();
  });
}

export async function synthesizeVoice(text, signal) {
  const deadline = AbortSignal.timeout(120_000);
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const edge = await voiceExecutable("edge-tts");
  return withScratch(signal, async (directory) => {
    await writeFile(path.join(directory, "reply.txt"), text, { signal, mode: 0o600 });
    await run(edge, ["--file", "reply.txt", "--voice", "en-US-AriaNeural", "--write-media", "reply.mp3"], directory, signal);
    return readFile(path.join(directory, "reply.mp3"));
  });
}
