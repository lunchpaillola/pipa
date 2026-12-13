import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { createRoutine, createRoutineScheduler, loadRoutineState, requestRoutineRun } from "../../src/routines.mjs";
import { pipaPaths } from "../../src/state.mjs";

const atRequest = "2026-12-01T12:00:00.000Z";
const atDue = "2026-12-01T12:00:10.000Z";
const atSecond = (second: number) => new Date(Date.parse(atRequest) + second * 1000).toISOString();
const id = "recovery";
const bug = "duplicate-recovered-delivery";
const modes = ["missed", "pending", "interrupted", "completed"] as const;
type Mode = typeof modes[number];
type Action = { op: "stage"; mode: Mode } | { op: "recover"; second: number };
const receipt = { trigger: "run-now", occurrenceAt: atRequest };

const routines = host({
  async open(ctx) {
    const home = await mkdtemp(join(tmpdir(), "pipa-recovery-tear-"));
    return { home, paths: pipaPaths(home), attempts: [] as { trigger: string; occurrenceAt: string }[], bug: ctx.bug };
  },
  async act(app, action: Action) {
    const { paths, attempts } = app;
    const recovery = action.op === "recover";
    const now = recovery ? atSecond(action.second) : atRequest;
    const interrupted = action.op === "stage" && action.mode === "interrupted";
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const scheduler = createRoutineScheduler({
      paths,
      now: () => now,
      setInterval: () => ({ unref() {} }),
      clearInterval() {},
      async execute({ trigger, occurrenceAt }) {
        attempts.push({ trigger, occurrenceAt });
        if (recovery && app.bug === bug) attempts.push({ trigger, occurrenceAt });
        if (interrupted) {
          started.resolve();
          await release.promise;
        }
        return { status: "succeeded" };
      },
    });
    try {
      if (action.op === "stage") {
        await createRoutine({
          id, prompt: "Synthetic recovery check", timezone: "UTC",
          schedule: { type: "once", at: atDue },
          destination: { channelId: "C123", threadTs: null },
        }, { paths, now });
        if (action.mode !== "missed") await requestRoutineRun(id, now, paths);
        if (interrupted || action.mode === "completed") {
          const tick = scheduler.tick();
          if (interrupted) {
            await Promise.race([started.promise, tick]);
            scheduler.stop();
            release.resolve();
          }
          await tick;
        }
      } else await scheduler.start();
      await scheduler.drain();
    } finally {
      scheduler.stop();
      release.resolve();
      await scheduler.drain();
    }
  },
  async observe(app) {
    return { routines: (await loadRoutineState(app.paths.routines)).routines, attempts: app.attempts.slice() };
  },
  async close(app) {
    await rm(app.home, { recursive: true, force: true });
  },
});

export default test({
  id: "routine-startup-recovery",
  maxSteps: 4,
  bug,
  hosts: { routines },
  state: () => ({ mode: null as Mode | null, second: 0, firstRecovery: null as number | null }),
  choices({ state }): Choice<Action>[] {
    if (state.mode !== null) return [1, 9, 10, 11].map(delta => choice({ op: "recover", second: state.second + delta }));
    return modes.map(mode => choice({ op: "stage", mode }));
  },
  act(w, action: Action) {
    if (action.op === "stage") w.state.mode = action.mode;
    else {
      w.state.second = action.second;
      w.state.firstRecovery ??= action.second;
    }
    w.hosts.routines.send(action);
  },
  check({ state: { mode, second, firstRecovery }, snapshots: { routines } }) {
    if (mode === null) return;
    const recovered = firstRecovery !== null;
    const expired = second >= 10;
    const done = mode === "completed" || (mode !== "missed" && recovered);
    const attemptedBefore = mode === "interrupted" || mode === "completed";
    const retried = recovered && (mode === "pending" || mode === "interrupted");
    expect(routines.attempts, "startup-delivery-attempts").toEqual([
      ...(attemptedBefore ? [receipt] : []), ...(retried ? [receipt] : []),
    ]);
    expect(routines.routines.map(routine => ({
      id: routine.id, status: routine.status, nextRunAt: routine.nextRunAt,
      runRequestedAt: routine.runRequestedAt, lastRun: routine.lastRun,
    })), "startup-durable-outcome").toEqual([{
      id,
      status: expired ? "inactive" : "active",
      nextRunAt: expired ? null : atDue,
      runRequestedAt: done || mode === "missed" ? null : atRequest,
      lastRun: done ? {
        ...receipt, status: "succeeded", completedAt: mode === "completed" ? atRequest : atSecond(firstRecovery!),
        errorCode: null, errorSummary: null,
      } : null,
    }]);
  },
});
