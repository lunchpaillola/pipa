import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { createRoutine, createRoutineScheduler, deleteRoutine, editRoutine, loadRoutineState } from "../../src/routines.mjs";
import { pipaPaths } from "../../src/state.mjs";

const epoch = Date.parse("2026-12-01T12:00:00.000Z");
const iso = (second: number) => new Date(epoch + second * 1000).toISOString();
const id = "pilot";
const prompt = "  original prompt\n";
const updatedPrompt = "  edited prompt\n";
const destination = { channelId: "C123", threadTs: "123.456" };
const timezone = "UTC";
const bug = "wrong-delivery-prompt";

type Action =
  | { op: "save" | "reschedule"; at: string }
  | { op: "edit" | "deactivate" | "delete" }
  | { op: "advance"; second: number };
type Run = { id: string; prompt: string; destination: typeof destination; trigger: string; occurrenceAt: string };
type Saved = {
  prompt: string;
  at: string;
  status: "active" | "inactive" | "completed";
  lastRun: { trigger: string; occurrenceAt: string; completedAt: string; status: string; errorCode: null; errorSummary: null } | null;
};

async function fileStamp(file: string) {
  try {
    const info = await lstat(file);
    return [info.ino, info.size, info.mtimeMs, info.ctimeMs];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

const routines = host({
  async open(ctx) {
    const home = await mkdtemp(join(tmpdir(), "pipa-routine-tear-"));
    const paths = pipaPaths(home);
    const app = { home, paths, second: 0, deliveries: [] as Run[] };
    const scheduler = createRoutineScheduler({
      paths,
      now: () => iso(app.second),
      execute(snapshot) {
        app.deliveries.push({
          id: snapshot.id,
          prompt: ctx.bug === bug ? "incorrect synthetic prompt" : snapshot.prompt,
          destination: snapshot.destination,
          trigger: snapshot.trigger,
          occurrenceAt: snapshot.occurrenceAt,
        });
        return { status: "succeeded" };
      },
    });
    return { app, scheduler };
  },
  async act({ app, scheduler }, action: Action) {
    app.deliveries.length = 0;
    const options = { paths: app.paths, now: iso(app.second), allowedChannelIds: [destination.channelId] };
    switch (action.op) {
      case "save": {
        const schedule = { type: "once", at: action.at };
        const input = { id, prompt, schedule, timezone, destination };
        const files = [app.paths.routines, app.paths.routinesLock];
        const before = await Promise.all(files.map(fileStamp));
        const preview = await createRoutine(input, { ...options, preview: true });
        // The state writer uses an atomic rename, even if the bytes would be identical.
        expect(await Promise.all(files.map(fileStamp)), "preview-does-not-write").toEqual(before);
        expect(preview.nextRunAt, "preview-due-time").toEqual(action.at);
        await createRoutine(input, options);
        break;
      }
      case "edit":
        await editRoutine(id, { prompt: updatedPrompt }, options);
        break;
      case "reschedule":
        await editRoutine(id, { schedule: { type: "once", at: action.at } }, options);
        break;
      case "deactivate":
        await editRoutine(id, { status: "inactive" }, options);
        break;
      case "delete":
        await deleteRoutine(id, app.paths);
        break;
      case "advance":
        app.second = action.second;
        await scheduler.tick();
        await scheduler.drain();
        break;
    }
  },
  async observe({ app }) {
    return { routines: (await loadRoutineState(app.paths.routines)).routines, deliveries: app.deliveries.slice() };
  },
  async close({ app }) {
    // Manual ticks are drained before returning; no timer is started.
    await rm(app.home, { recursive: true, force: true });
  },
});

export default test({
  id: "routine-one-shot",
  maxSteps: 12,
  bug,
  hosts: { routines },
  state: () => ({ second: 0, saved: null as Saved | null, deliveries: [] as Run[] }),
  choices(w): Choice<Action>[] {
    const { second, saved } = w.state;
    const actions: Choice<Action>[] = [
      choice({ op: "advance", second: second + 1 }),
      choice({ op: "advance", second: second + 2 }),
      choice({ op: "advance", second: second + 3 }),
    ];
    if (!saved) {
      actions.push(choice({ op: "save", at: iso(second + 2) }, 3));
    } else {
      actions.push(choice({ op: "delete" }));
      if (saved.status === "active") {
        actions.push(choice({ op: "edit" }), choice({ op: "reschedule", at: iso(second + 3) }), choice({ op: "deactivate" }));
      }
    }
    return actions;
  },
  act(w, action: Action) {
    const { state } = w;
    state.deliveries = [];
    switch (action.op) {
      case "save":
        state.saved = { prompt, at: action.at, status: "active", lastRun: null };
        break;
      case "edit":
        state.saved!.prompt = updatedPrompt;
        break;
      case "reschedule":
        state.saved!.at = action.at;
        break;
      case "deactivate":
        state.saved!.status = "inactive";
        break;
      case "delete":
        state.saved = null;
        break;
      case "advance": {
        state.second = action.second;
        const { saved } = state;
        const now = iso(action.second);
        if (saved?.status === "active" && saved.at <= now) {
          state.deliveries.push({ id, prompt: saved.prompt, destination, trigger: "scheduled", occurrenceAt: saved.at });
          saved.status = "completed";
          saved.lastRun = { trigger: "scheduled", occurrenceAt: saved.at, completedAt: now, status: "succeeded", errorCode: null, errorSummary: null };
        }
        break;
      }
    }
    w.hosts.routines.send(action);
  },
  check(w) {
    const { saved, deliveries } = w.state;
    const snapshot = w.snapshots.routines;
    expect(snapshot.deliveries, "scheduled-delivery").toEqual(deliveries);
    expect(snapshot.routines.map((routine) => ({
      id: routine.id,
      prompt: routine.prompt,
      timezone: routine.timezone,
      destination: routine.destination,
      schedule: routine.schedule,
      status: routine.status,
      nextRunAt: routine.nextRunAt,
      lastRun: routine.lastRun,
    })), "persisted-lifecycle").toEqual(saved ? [{
      id,
      prompt: saved.prompt,
      timezone,
      destination,
      schedule: { type: "once", at: saved.at },
      status: saved.status,
      nextRunAt: saved.status === "active" ? saved.at : null,
      lastRun: saved.lastRun,
    }] : []);
  },
});
