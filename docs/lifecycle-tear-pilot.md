# Tear pilot: conversation lifecycle and routine recovery

This extends the [original routine model](routine-tear-pilot.md) on [STU-989](https://linear.app/lunchpaillabs/issue/STU-989/pipa-pilot-tear-model-based-testing-for-lifecycle-reliability). Tear 0.3.1 remains a pinned development dependency. The models use fresh private temporary storage and no real accounts, notification transport, native engine process, or paid service.

## Contracts and limits

**Conversation lifecycle.** The model calls Pipa's real `createConversationRunner` with the native-steering policy and real disk-backed `createSessionStore`. Fake executor completion and first session assignment wait behind a promise so a second submit can queue before the first ID exists. The model checks admission order, persisted mapping, return outcomes, successful runner callback receipts and zero native abort requests. Closing suppresses late results and stops the old admissions. The fixture drains and joins the old jobs for cleanup; it does not model drain latency. The new runner opens the same store from disk and continues a saved session without admitting or delivering old queued inputs. Pipa does not store that queue or the completed reply in `sessions.json`. This does not model the app's Slack subscription restoration or serialized binder, native v2 background delivery, or the live OpenCode queue/history.

**Routine startup recovery.** The model calls the real `requestRoutineRun`, scheduler `tick`/`stop` and a fresh scheduler's `start` on the same disk, with an injected clock and no real timer. It varies three startup times around or after the schedule boundary from four initial states: scheduled-only, explicit request before execution, stopped execution before outcome commit, and persisted completion. Startup keeps a future schedule and skips an occurrence at or before startup time. It retains a still-pending explicit request with its original timestamp, and retains an already written outcome without redispatching that request. The interrupted case deliberately observes two fake executor attempts for the same request. It does not claim exactly-once delivery. Existing restart tests exercise the real watcher/worker logic with fake process and IPC boundaries; the Tear model does not start that process chain or simulate a crash during an atomic file write.

## Reproduce

Use Node 22.13+ and Bun on `PATH` in a development checkout with its locked dev dependencies installed.

```sh
npm run test:tear:lifecycle -- --runs 200 --seed 989 --time 60s
npm run test:tear:lifecycle -- --runs 1000 --seed 1989 --time 60s
npm run test:tear:routines -- --runs 1000 --seed 1989 --time 60s
node --test test/app.test.mjs test/state.test.mjs test/routines.test.mjs test/restart.test.mjs test/opencode-v2.test.mjs
```

Use individual files for recorded traces. Replace `<new-directory>` with a different path for each run:

```sh
./node_modules/.bin/tear test scripts/verification/sessions.tear.ts --runs 1 --seed 993 --record <new-directory>
./node_modules/.bin/tear test scripts/verification/recovery.tear.ts --runs 1 --seed 991 --record <new-directory>
./node_modules/.bin/tear test scripts/verification/recovery.tear.ts --runs 1 --seed 988 --record <new-directory>
```

- **Session 993:** closing stops the first active and second queued turns before any mapping is committed. A fresh turn creates and completes `ses_fixture`; after another interruption a new runner reuses that mapping. Cancelled turns get no successful receipt, and queued turns do not get admitted. Seed 989 also records a completion admitting the next queued turn with the newly saved ID.
- **Recovery 991:** the explicit request is still on disk after the interrupted fake execution. A new scheduler starts exactly at the due boundary, records the outcome under the original request time, clears the marker and does not attempt it on a later startup. Seed 988 retains a saved outcome without another attempt; seed 990 starts before and then after the scheduled-only occurrence and never attempts it.

## Negative controls

Run either file with `--runs 200 --seed 989 --time 60s --plant-bug` to ask Tear to substitute an incorrect session ID in the runner receipt or duplicate a fake executor attempt on recovery. Neither control changes production code or sends anything. These are expected failures, followed by exact replay with and without the plant:

```sh
session=tpbt1_VFBCVAEBmH3MD6HdZlgDAAABAAAAAAAAAwAAAAAAAAIAAAAAs1g7yg
recovery=tpbt1_VFBCVAEBpcdci9M9PbUCAAEEAAAAAAAABAAAAABiSCxe
./node_modules/.bin/tear test scripts/verification/sessions.tear.ts --test conversation-lifecycle --plant-bug --replay "$session" --twice
./node_modules/.bin/tear test scripts/verification/recovery.tear.ts --test routine-startup-recovery --plant-bug --replay "$recovery" --twice
```

Planted replays exit 1 at `runner-delivery-receipts` (queue/complete) and `startup-delivery-attempts` (pending/recover). Replace `--plant-bug` with `--fixed` on either command to observe the same history passing with exit 0. Exit 2 is inconclusive and exit 3 is an invocation or infrastructure error, not a product failure.

## CI impact

No workflows, Node default discovery, mandatory test commands, install hooks or Bun requirements change. The original PR adds Tear and one matching optional platform CLI to ordinary development `npm ci` on supported platforms; this extension makes no additional dependency or lockfile change. CI installs the locked dev dependencies but does not run these models. No apples-to-apples CI timing comparison was made.

## Results and recommendation

Measured on macOS arm64, Node 22.23.2, Bun 1.3.6 and Tear 0.3.1:

| Check | Result |
| --- | --- |
| New models, seed 989 | 200/200 each; 2,000 session actions and 800 recovery actions; 5.16 s combined wall time |
| New models, seed 1989 | 1,000/1,000 each; 10,000 session actions and 4,000 recovery actions; 21.59 s combined wall time |
| Original routine model, seed 1989 | 1,000/1,000; 12,000 actions; 27.11 s |
| Existing app, state, routine, restart and v2 adapter suites | 299 passed |
| Default Node discovery and package dry run | Neither discovers nor packages the opt-in models, respectively |

The completed campaigns ran within their caps with zero failures or inconclusive results. Recovery exercises the four cut points at varied controlled startup times; sequence counts are trials, not counts of unique histories. Both deliberately wrong receipts failed and replayed as expected. No product bug surfaced.

Keep the tests opt-in. Use 200 trials per model when changing session admission or persisted scheduling, and 1,000 for lifecycle changes or regression investigation. Two small oracles and the existing Bun prerequisite are the maintenance cost. The local timing and replay results support keeping the pilot available; they do not establish a case for mandatory CI execution.
