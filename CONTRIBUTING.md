# Contributing

Issues and focused pull requests are welcome. Open an issue before starting a large change so the approach can be agreed on first.

## Your first contribution

1. Pick an [open issue](https://github.com/lunchpaillola/pipa/issues) or describe your idea in a new issue. Small documentation fixes are welcome too.
2. [Fork the repository](https://github.com/lunchpaillola/pipa/fork), clone your fork, and create a branch:

   ```sh
   git clone https://github.com/YOUR-USERNAME/pipa.git
   cd pipa
   git switch -c docs/my-change
   ```

3. Install dependencies, make your change, and add a regression test if behavior changes. Do not commit tokens or local Pipa state. Then run the applicable checks in [Development](#development) so the checks you list in the pull request validate your change.
4. Commit your changes with a `type(scope): summary` message, then push the branch to your fork:

   ```sh
   git add path/to/changed-file path/to/regression-test-if-any
   git status # confirm every file you changed is staged
   git commit -m "docs(contributing): describe my change"
   git push -u origin docs/my-change
   ```

5. Open a pull request from your fork's branch to `lunchpaillola/pipa`'s `main`. Describe the change, link any related issue, and list the checks you ran. Respond to review feedback on the same branch; new commits update the pull request.

## Development

Pipa requires Node.js 22.13 or newer.

```sh
npm ci
npm test
npm run test:pack
```

Keep changes small, include a regression test for behavior changes, and never commit Slack tokens or files from `~/.pipa`.

The local task view uses a checked-in, self-contained shadcn build. After changing `src/task-ui/` source, run `npm run build:task-ui` and commit `src/task-ui/bundle.html` alongside the source. `npm run build:task-ui -- --check` verifies freshness without writing. The browser regression is `node scripts/verification/task-page-browser.mjs` (Google Chrome, or set `CHROME_BIN`). The optional `npm run test:task-ui:native` browser suite tests the checked-in bundle through Playwright and local Chrome; set `CHROME_BIN` on non-macOS hosts. The browser suites are opt-in locally; `npm test` retains Node’s ordinary test discovery. CI runs both browser suites using its installed Chrome. Runtime clients do not need build dependencies or network-loaded assets.

Pull requests run one Linux CI job covering state, Slack actions and replies,
routines, and the OpenCode v2 adapter. There is no repeat run on `main` or before npm publish.
`npm test` and `npm run test:pack` remain available for local verification. Add
focused regression tests for behavior changes.

For optional runtime compatibility checks, run `node --test scripts/verification/self-check.mjs`
and `npm run test:beta -- --report=beta-smoke.json`: real 1.19.0 / 2.2.5 engines,
three modes, six cells and 24 applicable case observations per host, with scripted
local provider/Chat fixtures and no credentials or paid-provider quota.
The **OpenCode compatibility** workflow is manual-only. Its default runs this
smoke on Linux and macOS (12 cells total). For an optional Windows-only readiness
check, select `windows_readiness` in [Actions → OpenCode compatibility](https://github.com/lunchpaillola/pipa/actions/workflows/opencode-compatibility.yml),
or run `gh workflow run opencode-compatibility.yml --ref YOUR_BRANCH -f windows_readiness=true`.
The selected ref must contain the updated workflow; GitHub also requires the workflow
file to exist on the default branch (this workflow already does). The checkbox may
not appear in the default-branch UI until the change lands there. This check runs
package smoke and native Managed 2.2.5 startup, restart and stop instead of the
Linux/macOS matrix, even if `full_qualification` is also selected. Windows remains
outside the release scope; an unrun or failed check is not a passing result.
Select `full_qualification` or use
`npm run test:engines -- --migration` for the broad matrix. Smoke covers basic
startup, prompts/history, applicable restart and stop ownership. Richer files,
approvals and routines stay in retained unit tests and the broad manual matrix,
not the native beta promise; the existing Socket restart case retains its routine
flow. Deep crash/plugin/model/migration and live-client qualification stay separate.
It skips external restart worker-PID observation only, records that gap, and
keeps all selected failures and cleanup diagnostics strict. `releaseQualified`
remains false; no smoke or targeted subset authorizes publish or production changes.
Keep the no-secret PR lane separate from opt-in real Slack/provider execution.
See [testing](docs/pipa-testing.md) and [compatibility/rollback](docs/opencode-compatibility.md).
No supported minimum or release qualification is implied by a subset of native passes.

For session-form changes, run `node scripts/verification/slack-forms-native.mjs`
with the target v2 `opencode` on PATH. An optional positional filename saves the
JSON report. This starts a disposable native server with isolated HOME/XDG and
database storage, drives real forms through Pipa's Slack callbacks, and asserts
the native answers, cancellation, rejection/retry and Slack payload-size limits.
It also runs a native question tool with a scripted loopback provider. It needs
no Slack tokens or paid-provider credentials. Captured Slack transport does not
verify visual rendering or real file uploads; those still need a test Slack app.

For missing-location recovery, run `node scripts/verification/slack-location-native.mjs`
with the target v2 engine on PATH. It uses disposable native storage and a scripted
local provider, preserves idle/queued session history across a test-only engine
restart, removes only empty test-owned folders, and verifies one native completion
of both the rejected current request and any previously queued work. An optional
positional filename saves the JSON report; no Slack or paid-provider tokens are used.

The current native v2 target to qualify is **2.2.5**, alongside historical v2 **2.0.29** and v1 pins **1.18.35 / 1.19.0**. The SDK remains pinned to `@opencode/client@2.0.29` until qualified; its version is not the native engine target. These are qualification inputs, not passing compatibility results or a release recommendation.

For model-selection changes, iterate with `node --test test/state.test.mjs test/opencode.test.mjs test/models.test.mjs test/app.test.mjs test/routines.test.mjs test/cli.test.mjs`, then run both required checks above.

### Isolated Slack model smoke

Use a distinct Slack test app and a separate `PIPA_HOME` (the parent of `.pipa`), with its own app/bot tokens, working directory, and channel/user allowlists. Install the slash command derived from its configured `botName` (for example, `Chopper` -> `/chopper`) and grant `commands`. The generated manifest also suggests `/pipa`; omit that alias when another app already owns it, unless intentionally transferring that command. Enable Socket Mode and interactivity, reinstall or reauthorize, and invite the test app to the allowed channel. The generated manifest and runtime must use the same normalized name; a Slack app/bot rename alone does not update command registration or local config. Never run a second Socket listener with production credentials or restart production Pipa for a smoke test.

Isolate OpenCode HOME/XDG, database, configuration, and supported platform-specific storage paths separately; `PIPA_HOME` isolates only Pipa state. Migration rehearsals use stopped, matched Pipa/OpenCode snapshots and disposable copies, never the only copy of a real profile. Preserve existing profile files; v2 no longer uses the old recovery journal or gates intake on it.

1. Open the installation's model command (for example `/chopper model`), verify the loading window becomes a searchable picker, search by name/ID/provider and save model A, wait for the private saved confirmation, then reopen to verify the selection. With a large catalog, verify a model beyond the first 100 matches is searchable and remains selected on reopen. Closing the loading window must not reopen it when discovery finishes.
2. Send an ordinary request and inspect the completed OpenCode assistant message's provider/model metadata. HTTP acceptance or asking the model which model it is does not prove selection.
3. Save model B and reply in that same Slack thread. Verify completed metadata still names A and the session/history is retained. Start a new thread and verify it uses B. Restart the test profile and verify both threads retain their models.
4. Cancel another picker and verify no setting changed. Restart only the test profile and reopen to verify persistence.
5. Record selected IDs, completed metadata, and a short existing Slack conversation link separately from automated outcomes. Clean up only test-owned processes/state. Without the isolated app/profile, record the live-smoke gap rather than presenting adapter tests as live evidence.

Also check `mentionOnly`: unmentioned replies in subscribed threads are ignored when enabled and accepted when disabled; mentions still continue the same session. Routine create/preview must snapshot the selected default, and later default changes must not rewrite that saved model. During shutdown, pending model saves drain before Slack disconnects; accepted Socket event acknowledgments have a bounded drain after ingress detaches. Verify restart readiness and recovery separately from model-save confirmation.

For an existing profile, test `pipa manifest` as a read-only local-template export: credentials must be absent and config, sessions, routines, and any legacy manifest file must remain unchanged. It must not contact Slack or claim to preserve unknown remote app settings. Use the README's existing-installation upgrade path instead of rerunning `pipa init`. Native adapter tests cover both named/alias entry points with the same user/channel authorization; inspect the installation identity in the modal before saving via a shared alias.

## Releases

Use the [release notes template](docs/release-notes-template.md) when preparing
a GitHub release.

Pipa follows Semantic Versioning:

- New backward-compatible capability: minor release (`0.1.0` to `0.2.0`)
- Backward-compatible fix: patch release (`0.2.0` to `0.2.1`)
- Breaking change: discuss the version before release

Prepare the release PR with matching versions in `package.json` and
`package-lock.json` and the release notes. Merging does not publish the package.

1. With owner approval, confirm the npm version is unused and record the current
   `latest` and `beta` tags. Tag the actual merge commit as `v<version>`.
2. From a clean checkout of that commit, run `npm pack --json` into a private
   directory. Inspect the package contents for private files and record the
   integrity of the exact archive. There is no second test run for publication.
3. The authorized publisher runs `npm publish "$TARBALL" --tag "$NPM_TAG" --access public`
   with `latest` for stable or `beta` for a prerelease. Keep the other tag unchanged.
4. Verify the public npm version, integrity and tags, then create the matching
   GitHub release (marked pre-release for `beta`). Installing or restarting a
   running instance is a separate owner-approved operation.

### Optional: publish with GitHub Actions and npm Trusted Publishing

Do not activate this route until `publish.yml` is merged and a separately
approved release is ready. In GitHub, first configure the `npm-publish`
environment with **Selected branches and tags**: allow only the branch `main`,
with no tag rule. The environment policy is the external ref guard: a branch
that changes the workflow could remove the YAML checks. Confirm the owner
controls changes to this workflow on `main` before granting npm trust.

The npm package owner then binds [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
for `@usepipa/pipa` to `lunchpaillola` / `pipa`, workflow **`publish.yml`**,
environment **`npm-publish`**. Enable **npm publish**, leave standalone
**npm dist-tag** disabled, and do not add an npm token. A new binding expires
unless its first publish succeeds within two days. This setup does not approve
or trigger a release.

For an approved release, keep steps 1 and 2 above: tag the actual merged
release commit and inspect and retain its archive. Use the same Node/npm
versions pinned in the workflow and `npm pack --ignore-scripts --json` from
a clean checkout. In place of step 3, Lola (`lunchpaillola`) manually dispatches
**Publish to npm** on **`main`** with the full merged SHA, version, channel
(`beta` for `X.Y.Z-beta.N`, `latest` for `X.Y.Z`), and the pack output's
`integrity`. The workflow only publishes if its archive matches those inspected
bytes. Reruns are disabled; if a run is ambiguous, reconcile public registry
state before deciding whether a fresh approved dispatch is needed.

Use the run summary and public registry receipt before completing step 4.
For an older release commit, GitHub/npm provenance identifies the workflow's
`main` dispatch revision; the run summary records the actual source commit
and inspected archive integrity. The workflow does not tag, create the GitHub
release, install, or restart.

Historical release procedures are in the [0.6.0 notes](docs/release-0.6.0.md)
and the [beta.5 notes](docs/beta-release.md).
