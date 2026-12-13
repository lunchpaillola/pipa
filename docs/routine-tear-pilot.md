# Tear routine pilot

This is the original routine scheduling slice of [STU-989](https://linear.app/lunchpaillabs/issue/STU-989/pipa-pilot-tear-model-based-testing-for-lifecycle-reliability). See the [session and recovery extension](lifecycle-tear-pilot.md) for the other models. The pilot adds no runtime behavior, release step, or CI job.

## Contract under test

The model drives the real `createRoutine`, `editRoutine`, `deleteRoutine`, and `createRoutineScheduler` in [`src/routines.mjs`](../src/routines.mjs). Each trial uses one reusable slot, one-shot UTC schedules, and its own temporary home. The runner reads the real `routines.json` through `loadRoutineState` after every action. Before each save, it previews the same candidate and checks that preview leaves the state and lock paths absent or unchanged (including file identity, so a byte-identical atomic rewrite fails). The model holds the expected values supplied by its actions; it does not call the production schedule calculator to get its expectations.

- Save preserves the exact prompt, timezone, destination, and due time. Prompt edits keep the due time; rescheduling changes it.
- Advancing the injected clock triggers a real scheduler tick and waits for its real outcome write. The fake delivery receives the exact saved prompt and destination once, at or after the active occurrence. The saved routine becomes `completed`, clears `nextRunAt`, and records both occurrence and completion time; later ticks do not deliver it again.
- Deactivation leaves an inactive record and clears its next run; deletion removes the record. Neither delivers when the clock crosses the old due time.

These are sequential action histories with real filesystem I/O, not arbitrary async interleavings. No startup reconciliation, restart, session lifecycle, DST, recurrence, in-flight cancellation, destination changes, real Slack or OpenCode calls, or crash-window delivery guarantee is covered by this model. Existing examples cover several of those routine cases separately.

## Reproduce

Use a development checkout, Node 22.13 or newer, and Bun on `PATH` (verified with 1.3.6). `npm ci` installs pinned dev-only `@anomaly/tear@0.3.1` and the matching platform CLI. `npm test` does not discover the Tear model.

```sh
npm run test:tear:routines -- --runs 200 --seed 989 --time 60s
npm run test:tear:routines -- --runs 1000 --seed 1989 --time 60s
node --test test/routines.test.mjs test/app.test.mjs
node --test --test-name-pattern='preview normalizes|create, list, show|routine creation|reactivating a stale|rejects malformed and disallowed destinations' test/cli.test.mjs
```

For the isolated negative control, add `--plant-bug` to the 200-trial command. It substitutes a wrong prompt **only in the test's fake delivery record**. Exit `1` at `assert:scheduled-delivery@/0/prompt` is expected. Rerun the printed replay command with `--twice` to verify the same failure twice; replay it with `--fixed` instead of `--plant-bug` to verify that the same history passes without the substitution. Tear exit `2` is inconclusive and `3` is an infrastructure/usage error, neither a product failure nor a passing run. Check actual trial counts if the time cap is reached.

```sh
token=tpbt1_VFBCVAEBYGpHkIwjLScDAAMEAAAAAAAABwAAAAAAAAcAAAAAC8uKjg
npm run test:tear:routines -- --test routine-one-shot --plant-bug --replay "$token" --twice
npm run test:tear:routines -- --test routine-one-shot --fixed --replay "$token" --twice
```

## Written walkthrough

The isolated Node CLI regression launches `bin/pipa.mjs` to preview without saving, create/show/edit, deactivate, reactivate and delete, then confirms the empty list. No Slack transport is started. For the new harness, these single-trial recordings show what clock advancement did to actual stored state and the fake-delivery log:

```sh
npm run test:tear:routines -- --runs 1 --seed 993 --record <new-directory>
npm run test:tear:routines -- --runs 1 --seed 990 --record <another-new-directory>
```

- **993:** preview and save for `12:00:02Z`, reschedule to `12:00:03Z`, edit the prompt, and advance to `12:00:03Z`. The captured dispatch uses the edited prompt, and disk shows `completed` with no next run. A later tick captures no repeat. Another save is deleted before its due time; crossing that time captures no delivery.
- **990:** preview and save for `12:00:02Z`, deactivate, then advance to `12:00:02Z`. Disk keeps the inactive record and the delivery log stays empty. After deletion, another preview leaves the existing empty state untouched before saving.

No review video: this PR changes developer verification only and adds no customer-facing screen or behavior.

## Results and recommendation

Measured on macOS arm64, Node 22.23.2, Bun 1.3.6 and Tear 0.3.1:

| Run | Result |
| --- | --- |
| Seed 989 | PASS, 200/200 sequences, 2,400 actions in 6.46 s |
| Seed 1989 | PASS, 1,000/1,000 sequences, 12,000 actions in 30.08 s |
| Planted wrong prompt | Expected FAIL (exit 1) in 0.73 s, shrunk to preview/save → advance before due → advance to due. `--twice` reproduced it (exit 1, 0.50 s); the non-planted replay passed (exit 0, 0.49 s). This checks the delivery oracle, not a production scheduler defect. |
| Existing routine and app suites | PASS, 180 tests |
| Existing isolated routine CLI subset | PASS, 5 tests; the subprocesses exercised the actual CLI with fixture configuration |
| Node test discovery and npm pack dry run | PASS; no Tear test is discovered by Node's default discovery or included in the package |

No in-scope product defect surfaced. An initial harness invocation rejected `concurrency: 1` in the Tear test definition; removing it selects the runner's default sequential model. That invocation is not counted in either campaign. Neither completed campaign reached its time cap or masked failures.

Keep this as an **opt-in** test for changes to routine persistence or scheduling. Start with 200 sequences; use 1,000 when modifying the scheduler lifecycle or investigating a regression. The pilot gave us thousands of ordered histories and a replayable counterexample for the negative control, but found no product defect. The cost here was roughly 6–30 seconds per run and about 10 MiB of extra installed dev files, plus Bun and the upkeep of one small oracle. That supports local use, not a mandatory CI job or expanding to session/restart before review.
