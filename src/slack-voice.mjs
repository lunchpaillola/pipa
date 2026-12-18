import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

export async function transcribeVoice(data, signal) {
  const deadline = AbortSignal.timeout(120_000);
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  signal?.throwIfAborted();
  const model = process.env.PIPA_WHISPER_MODEL;
  if (!model || !path.isAbsolute(model) || !(await stat(model).catch(() => null))?.isFile()) {
    throw new Error("PIPA_WHISPER_MODEL must be the absolute path to a local Whisper model file.");
  }
  return withScratch(signal, async (directory) => {
    await writeFile(path.join(directory, "input.audio"), data);
    // Give Whisper only a normalized WAV, not untrusted media that can request other inputs.
    await run("ffmpeg", [
      "-nostdin", "-protocol_whitelist", "file",
      "-format_whitelist", "mov,ogg,matroska,wav,mp3,aac,flac",
      "-i", "input.audio", "-vn", "-ac", "1", "-ar", "16000", "voice.wav",
    ], directory, signal);
    await run("whisper", [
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
  return withScratch(signal, async (directory) => {
    // say interprets double brackets as commands even when reading a text file.
    await writeFile(path.join(directory, "reply.txt"), text.replace(/\[(?=\[)/g, "[ "));
    await run("/usr/bin/say", ["-f", "reply.txt", "-o", "reply.aiff"], directory, signal);
    await run("ffmpeg", ["-nostdin", "-i", "reply.aiff", "reply.mp3"], directory, signal);
    return readFile(path.join(directory, "reply.mp3"));
  });
}
