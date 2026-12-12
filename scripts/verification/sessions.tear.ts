import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { createConversationRunner } from "../../src/app.mjs";
import { PipaRestartingError, PipaStoppedError } from "../../src/opencode.mjs";
import { createSessionStore, loadSessions, pipaPaths } from "../../src/state.mjs";

const thread = "slack:C123:123.456";
const session = "ses_fixture";
const bug = "wrong-session-receipt";
type Action = { op: "submit"; prompt: string } | { op: "complete" | "reopen" };
type Receipt = [prompt: string, sessionId: string | null];
type Outcome = [prompt: string, outcome: string];
type Job = {
  admitted: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
  done?: Promise<unknown>;
};

const conversations = host({
  async open(ctx) {
    const home = await mkdtemp(join(tmpdir(), "pipa-session-tear-"));
    const file = pipaPaths(home).sessions;
    const jobs = new Map<string, Job>();
    const admitted: Receipt[] = [];
    const delivered: Receipt[] = [];
    const outcomes: Outcome[] = [];
    const nativeAborts: string[] = [];

    async function createRunner() {
      const store = await createSessionStore(file);
      return createConversationRunner({
        sessionStore: store,
        interruptPrevious: () => false,
        abortTurn: async (id) => { nativeAborts.push(id); },
        async runTurn({ prompt, sessionId, signal, onSession }) {
          const job = jobs.get(prompt)!;
          admitted.push([prompt, sessionId]);
          job.admitted.resolve();
          // Let a queued follow-up arrive before the first native ID is known.
          await job.release.promise;
          if (!signal.aborted) await onSession(sessionId ?? session);
          // A late fake result must still be suppressed by the runner after close.
          return { text: prompt, sessionId: sessionId ?? session };
        },
      });
    }
    let runner = await createRunner();
    async function close(reason?: Error) {
      runner.close(reason);
      for (const job of jobs.values()) job.release.resolve();
      await runner.drain();
      await Promise.all([...jobs.values()].map(job => job.done));
      jobs.clear();
    }
    return {
      async submit(prompt: string) {
        const first = jobs.size === 0;
        const job: Job = { admitted: Promise.withResolvers(), release: Promise.withResolvers() };
        jobs.set(prompt, job);
        job.done = runner.enqueue(thread, {
          prompt,
          deliver: ({ text, sessionId }) => { delivered.push([text, ctx.bug === bug ? "ses_wrong" : sessionId]); },
          deliverFailure: () => undefined,
        }).then(result => {
          outcomes.push([prompt, result.error instanceof PipaStoppedError ? "stopped"
            : result.error ? "failed" : result.superseded ? "superseded" : "completed"]);
        }, () => { outcomes.push([prompt, "rejected"]); });
        if (first) await Promise.race([job.admitted.promise, job.done]);
      },
      async complete() {
        const [prompt, job] = jobs.entries().next().value!;
        job.release.resolve();
        await job.done;
        jobs.delete(prompt);
        const next = jobs.values().next().value;
        if (next) await Promise.race([next.admitted.promise, next.done]);
      },
      async reopen() {
        await close(new PipaRestartingError());
        runner = await createRunner();
      },
      async observe() {
        return {
          mapping: await loadSessions(file),
          admitted: admitted.slice(), delivered: delivered.slice(),
          outcomes: outcomes.slice(), nativeAborts: nativeAborts.slice(),
        };
      },
      async dispose() {
        try { await close(); }
        finally { await rm(home, { recursive: true, force: true }); }
      },
    };
  },
  async act(app, action: Action) {
    if (action.op === "submit") await app.submit(action.prompt);
    else await app[action.op]();
  },
  observe: app => app.observe(),
  close: app => app.dispose(),
});

export default test({
  id: "conversation-lifecycle",
  maxSteps: 10,
  bug,
  hosts: { conversations },
  state: () => ({
    serial: 0, pending: [] as string[], admitted: [] as Receipt[],
    delivered: [] as Receipt[], outcomes: [] as Outcome[],
  }),
  choices({ state }): Choice<Action>[] {
    const choices: Choice<Action>[] = [];
    if (state.pending.length < 2) choices.push(choice({ op: "submit", prompt: `turn ${state.serial + 1}` }, 3));
    if (state.pending.length) choices.push(choice({ op: "complete" }, 2), choice({ op: "reopen" }));
    else if (state.serial) choices.push(choice({ op: "reopen" }));
    return choices;
  },
  act(w, action: Action) {
    const { state } = w;
    if (action.op === "submit") {
      if (!state.pending.length) state.admitted.push([action.prompt, state.delivered.length ? session : null]);
      state.pending.push(action.prompt);
      state.serial++;
    } else if (action.op === "complete") {
      const finished = state.pending.shift()!;
      state.delivered.push([finished, session]);
      state.outcomes.push([finished, "completed"]);
      if (state.pending.length) state.admitted.push([state.pending[0], session]);
    } else {
      for (const pending of state.pending) state.outcomes.push([pending, "stopped"]);
      state.pending.length = 0;
    }
    w.hosts.conversations.send(action);
  },
  check({ state, snapshots: { conversations } }) {
    expect(conversations.mapping, "durable-thread-mapping").toEqual(state.delivered.length ? { [thread]: session } : {});
    expect(conversations.admitted, "ordered-admission").toEqual(state.admitted);
    expect(conversations.delivered, "runner-delivery-receipts").toEqual(state.delivered);
    expect(conversations.outcomes, "turn-outcomes").toEqual(state.outcomes);
    expect(conversations.nativeAborts, "no-native-abort-on-close").toEqual([]);
  },
});
