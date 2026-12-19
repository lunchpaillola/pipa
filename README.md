<p align="center">
  <a href="https://www.usepipa.com/opencode-slack?utm_source=github&utm_medium=repo_readme&utm_campaign=signup&utm_content=readme_banner">
    <img src="docs/assets/banner.png" alt="Pipa: run OpenCode from Slack" width="100%">
  </a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@usepipa/pipa"><img alt="npm" src="https://img.shields.io/npm/v/@usepipa/pipa?style=flat-square&color=2437F5&label=npm"></a>
</p>

<p align="center">
  <strong>Pipa turns OpenCode into a Slack agent. Start sessions and talk to OpenCode from Slack.</strong>
</p>

<p align="center">
  <a href="https://www.youtube.com/watch?v=rlTMdkPWPcA"><strong>Watch the four-minute setup video</strong></a>
  ·
  <a href="https://www.usepipa.com/opencode-slack?utm_source=github&utm_medium=repo_readme&utm_campaign=signup&utm_content=readme_how_it_works">How it works</a>
  ·
  <a href="CONTRIBUTING.md">Contributing</a>
  ·
  <a href="https://github.com/lunchpaillola/pipa/issues">Issues</a>
</p>

> **Early preview.** Features may break. Commands, configuration, and Slack behavior may change.

If Pipa is useful, [star the repo](https://github.com/lunchpaillola/pipa).

## Why Pipa

| What it does | What that means |
| --- | --- |
| **Thread sessions** | Mention Pipa to start a session. Reply in the thread to keep working. |
| **Routines** | Schedule work in your timezone. Send results to a channel or thread. |
| **Access control** | Choose which Slack channels, people, and bots can use Pipa. |

## Pipa for Teams

Pipa is free and open source. [Pipa for Teams](https://www.usepipa.com/teams?utm_source=github&utm_medium=repo_readme&utm_campaign=teams&utm_content=readme) is an optional service for organizations: deployment and configuration for agreed workflows using supported integrations, plus training and handover.

## Quickstart

**Runs on** macOS, Linux, and Windows. **Requires** Node.js 22.13 or newer, [OpenCode](https://opencode.ai) installed and authenticated, and a Slack workspace where you can create an app.

Use a supported Node LTS release. Node 23.0–23.3 require the experimental SQLite flag for shared tasks; upgrade to a supported LTS instead.

```sh
npm install --global @usepipa/pipa@latest
pipa init
pipa start
```

`pipa init` walks you through Slack setup and saves your profile under `~/.pipa`. Invite Pipa to an allowed channel and mention it. Follow the [four-minute setup video](https://www.youtube.com/watch?v=rlTMdkPWPcA) or the [written tutorial](https://www.usepipa.com/opencode-slack?utm_source=github&utm_medium=repo_readme&utm_campaign=signup&utm_content=readme_install_guide).

### Install with your agent

Paste this into your coding agent on the computer where Pipa will run:

```text
Help me install Pipa Local. Check prerequisites and whether a Pipa profile
already exists. Inspect only non-secret configuration fields; never print or
return credentials in tool output or chat. Ask me to complete Slack
authentication and app setup myself; never ask me to paste tokens into chat.
For a new installation, follow https://www.usepipa.com/install. For an existing
profile, do not run pipa init: use the README's upgrade instructions, explain
the steps and ask me before making changes, and back up the profile first.
```

### OpenCode version selection

Pipa automatically detects OpenCode v1 or v2 and selects its native adapter. There is no manual Pipa migration command. OpenCode owns its data/schema upgrades; installing Pipa does not install or upgrade OpenCode.

Unversioned installs use npm's `latest` tag; `@beta` selects the beta channel. Before upgrading, stop/drain Pipa and back up its profile. Keep your current OpenCode version initially. Do not rerun `pipa init` or start a second listener. Read the [release notes](https://github.com/lunchpaillola/pipa/releases) for limits and rollback steps.

## Security model

Pipa runs locally by default. Its OpenCode server listens on `127.0.0.1`; attached servers use their own network controls. Slack allowlists control who can send requests. Empty channel and human-user lists allow everyone otherwise eligible. Other bots are blocked unless listed.

**The working directory is a starting location, not a sandbox.** Allowed users can ask the agent to use the OpenCode profile's tools and permissions beyond that directory. Set channel and user allowlists before sharing Pipa.

Slack tokens stay in the local profile with private file permissions. OpenCode manages provider credentials. Keep tokens, passwords, and local state out of shared output and commits.

Read [SECURITY.md](SECURITY.md) for security boundaries and reporting.

## Local Socket Mode

Socket Mode connects Pipa to Slack through an outbound connection. You do not need a public web endpoint.

### Install

1. Install Pipa:

```sh
npm install --global @usepipa/pipa@latest
```

2. From the folder where you want Pipa to work, run:

```sh
pipa init
```

Follow the prompts to create and install the Slack app. Choose your working directory and set channel and user allowlists.

3. Start Pipa:

```sh
pipa start
```

Keep `pipa start` running. Invite Pipa to an allowed channel and mention it. Replies in that thread continue the same session without another mention. Different threads work independently.

On OpenCode v2, replies steer ongoing work, and background results can return to the thread. V1 interrupts the current turn when a new message arrives. Replies missed during a disconnect or restart are not recovered. After restart, send another message in the thread to resume background forwarding. Failed Slack deliveries are not replayed.

Start a Slack request with `Rich reply:` after mentioning Pipa (for example, `@Pipa Rich reply: show the support backlog trend`). Pipa can compose a native Slack card with text, sections, key fields, a table, or charts. If the card cannot render, Pipa sends the Markdown answer instead. Other replies still use Markdown.

Try `@Pipa Rich reply: give me a delivery dashboard with weekly hours, where the time went, and where we’re over budget` or `@Pipa Rich reply: compare our launch options and recommend what to do next`. Pipa chooses the layout; neither request needs a template.

Pipa sends only your current request, attachments/full links, and Slack channel/thread identity to OpenCode. It does not automatically fetch or inject earlier Slack messages, even for a new or replacement session. Existing OpenCode sessions retain their own conversation history. When earlier context is needed, the agent can explicitly read the Slack thread using its available Slack tools; old messages are context, not fresh permission to act.

When Pipa starts its own OpenCode v2 server for Slack, it registers `pipa_slack` automatically. These tools use the existing bot's Slack permissions and memberships, without starting another listener or falling back to a personal account. Invite the bot only to conversations you want it to be able to act in. If the helper isn't ready at startup, Pipa warns and continues to handle ordinary replies. Pipa does not configure these tools on attached servers or OpenCode v1.

Explicit Slack file transfers use `slack-files` inside the private Pipa profile directory. Stage a top-level file there to upload it; downloads (up to 10 MiB) are saved there without overwriting files. These downloads are kept for you to use or remove, unlike temporary incoming message attachments.

On v2, Pipa tries to continue the saved conversation normally. If OpenCode explicitly rejects the prompt because that session's working folder is missing, Pipa queues a native move to the configured starting folder, waits for the location to change, then resubmits that rejected request once. OpenCode owns active and queued work; Pipa does not veto, clear, or replay it. A short Slack heads-up is best-effort and never required for continuation. Missing files are not restored. Transport-uncertain requests are never automatically replayed. Startup, stop, and restart behavior are unchanged.

Startup waits for OpenCode and Slack to be ready, with no default overall timeout. Ctrl+C stops startup and processes Pipa owns, not attached servers. See [OpenCode compatibility](docs/opencode-compatibility.md) for startup, session, and upgrade details.

### Slack permissions

The generated manifest requests the out-of-box experience, **not a minimum set of mandatory permissions**. `pipa init` and `pipa start` explain missing capabilities from the bot token's reported grants, without blocking startup:

```text
✖ ERROR — Pipa cannot send text replies. Ask your Slack app admin to grant chat:write (bot) to enable replies.
⚠ WARNING — File uploads unavailable. To enable uploads, ask your Slack app admin to grant files:write (bot).
```

ERROR means a core path is unavailable; WARNING means an enhancement or channel-specific capability is unavailable. Each notice connects the consequence to its fix. Related private-channel follow-up/context losses share one notice. A single “Still available” line may identify unaffected public-channel text capabilities based on the reported scopes; it is not a live connection or provider test. The subsequent Socket Mode connection message does not establish that replies or every feature work.

Healthy grants produce no permission checklist. Missing `assistant:write` alone produces no notice when `chat:write` is present. Extra grants and scopes Pipa does not use are ignored. If scope metadata is unavailable or unusable, the existing check stays silent rather than guessing that permissions are missing. An actual authentication, Slack operation or OpenCode/provider error is separate; adding an optional Slack scope does not fix a provider/model failure.

#### Requested scopes and actual use

All links below describe current official Slack permissions. This audit covers Pipa and its pinned Slack adapter, not independently configured OpenCode tools or MCP integrations. “Required” applies to the named path, not every possible entry point. The xoxb bot token supplies all bot rows; Slack may also support these scopes on other token types.

| Scope | Token | Requirement and impact when absent |
| --- | --- | --- |
| [connections:write](https://docs.slack.dev/reference/scopes/connections.write/) | App-level (`xapp-`), requested separately during setup | **Core Socket Mode:** required to open the event connection. Not a bot scope. Managed profiles need no Slack permissions. |
| [app_mentions:read](https://docs.slack.dev/reference/scopes/app_mentions.read/) | Bot | **Core mention-event path:** allows the subscribed `app_mention` event. Without it that event path is unavailable; channel message subscriptions are separate entry paths. |
| [chat:write](https://docs.slack.dev/reference/scopes/chat.write/) | Bot | **Core replies:** sends text replies and interaction feedback. Without it Pipa cannot post ordinary replies. Also authorizes current processing-status calls. |
| [channels:history](https://docs.slack.dev/reference/scopes/channels.history/) | Bot | **Public-channel experience:** receives `message.channels` events and permits explicit public-thread reads. Without it unmentioned public-channel follow-ups are unavailable; new mention events are a separate path. |
| [groups:history](https://docs.slack.dev/reference/scopes/groups.history/) | Bot | **Private-channel experience:** the equivalent dependency for `message.groups` and explicit private-thread reads. Does not affect public-channel history. |
| [commands](https://docs.slack.dev/reference/scopes/commands/) | Bot | **Optional app slash command:** required for model and voice controls, not ordinary mentions/replies. Matching command registration and interactivity are also needed. |
| [files:read](https://docs.slack.dev/reference/scopes/files.read/) | Bot | **Optional incoming files:** the adapter downloads private attachment URLs using the bot token. Missing access can fail an attachment-bearing request; plain text does not need it. |
| [files:write](https://docs.slack.dev/reference/scopes/files.write/) | Bot | **Optional outgoing files:** the adapter uploads artifacts and full-form details. Artifact delivery has a text-only fallback, not a guarantee that every file-dependent interaction works. |
| [reactions:write](https://docs.slack.dev/reference/scopes/reactions.write/) | Bot | **Optional receipt/result reactions:** eyes/success/failure reactions are best-effort: rejections are caught, but a slow or pending receipt reaction can delay the reply because Pipa awaits it before enqueueing the turn. |
| [channels:read](https://docs.slack.dev/reference/scopes/channels.read/) | Bot | **Optional public-channel names:** adapter `conversations.info` lookups resolve channel references; denied lookups fall back to IDs. Not required for every text reply. |
| [groups:read](https://docs.slack.dev/reference/scopes/groups.read/) | Bot | **Optional private-channel names:** the corresponding metadata permission; denied lookups fall back to IDs. |
| [users:read](https://docs.slack.dev/reference/scopes/users.read/) | Bot | **Optional user names/profiles:** adapter `users.info` lookups enrich authors and mentions. IDs remain available for Pipa authorization. Email access is not requested. |
| [assistant:write](https://docs.slack.dev/reference/scopes/assistant.write/) | Bot | **Transitional alternative for processing status**, not required for ordinary replies or a prerequisite for DMs. Pipa currently calls only `assistant.threads.setStatus`; `chat:write` already satisfies that method. |
| [files:read](https://docs.slack.dev/reference/scopes/files.read/), [files:write](https://docs.slack.dev/reference/scopes/files.write/) | User (`xoxp-`), generated user grants | **Unused by Pipa's runtime:** Pipa accepts app/bot tokens, not a user token. These user grants do not authorize its bot downloads/uploads. The generated defaults are retained; Pipa does not automatically remove grants. |

As checked on November 16, 2026, Slack's [status-method documentation](https://docs.slack.dev/reference/methods/assistant.threads.setStatus/) and [scope-update changelog](https://docs.slack.dev/changelog/2026/03/05/set-status-scope-update/) allow **`chat:write` OR `assistant:write`**. Slack explicitly describes the latter as transitional and plans to accept only `chat:write`. Do not rely on it as a lasting alternative. Pipa keeps its existing best-effort typing call and default manifest; failed status calls do not block replies. The pinned adapter's comment about requiring `assistant:write` and the assistant split view predates this Slack change. This is documentation/contract evidence, not a live Slack rendering test.

Pipa does **not** request [canvases:read](https://docs.slack.dev/reference/scopes/canvases.read/) or [canvases:write](https://docs.slack.dev/reference/scopes/canvases.write/), or invoke canvas APIs. The adapter can recognize a canvas ID, but that is not canvas content support. No canvas permissions warning is warranted. DMs remain excluded; granting `assistant:write` does not enable them.

#### Enabling a capability

Enable only the optional capabilities you want. Use `pipa manifest` to inspect the local template, then merge the desired scopes/commands into the **existing** Slack app; do not overwrite a customized manifest or rerun `pipa init`. If you change granted scopes, Slack may require installation/reauthorization. A package upgrade alone does not change app grants.

Scopes alone are not sufficient: keep Socket Mode enabled, install/invite the bot to the intended channels, subscribe the matching events, and keep Pipa's channel/user allowlists correct. Private-channel access needs membership. Model slash commands also need matching definitions and interactivity; see [existing-installation upgrades](#upgrading-an-existing-installation). Scope metadata describes the bot token only, not app-level or user-token grants. App-token preflight remains separate and reports a required scope only for Slack's explicit `missing_scope` rejection. Permission notices are printed once per init/start invocation, not on each message or status attempt; no new logs or permission probes are added.

### Files

Include a text prompt with attachments. Incoming messages allow up to 10 model attachments, each at most 10 MiB. Temporary copies are removed after the turn. Your model must support the files you send.

Send a native Slack voice note with or without a caption in a thread Pipa already follows. Pipa transcribes the clip on its host and sends the transcript and caption to OpenCode, not the audio. The 10 MiB limit still applies to files forwarded to OpenCode, not to native voice notes.

For transcription, make `ffmpeg` and the Python `whisper` CLI available on Pipa's `PATH`. If the model isn't cached, Pipa posts a heads-up on the first eligible clip, downloads and verifies the default multilingual Whisper `base` model, then transcribes that clip. To use an existing model instead, set `PIPA_WHISPER_MODEL` to the absolute path of a readable, trusted local Whisper checkpoint.

Pipa removes temporary voice files after processing. If the process is killed abruptly, stale `pipa-voice-*` directories can remain in the host's temporary directory. An operator can remove them once no Pipa process is using them.

For optional spoken replies, [install the unofficial `edge-tts` CLI](https://pypi.org/project/edge-tts/7.4.2/) on the Pipa host and make it available on Pipa's `PATH` (for example, `uv tool install edge-tts==7.4.2`). Use your app's existing named slash command in the channel composer (for example, `/chopper voice`). It toggles spoken replies for that channel; when turning them on, Slack must accept a private notice that Pipa will send reply text to Microsoft for speech synthesis. There is no second confirmation. The setting starts off and resets when Pipa stops.

Voice notes are transcribed either way. When spoken replies are on, Pipa posts the text reply first, then attempts to add an MP3. Pipa sends only the assistant's reply text to Microsoft for synthesis, not the original audio or a separate transcript. Standalone typed requests stay text-only, and the text is still available if audio synthesis or upload fails.

Generated files must stay inside Pipa's private artifact directory under `.pipa/artifacts`. Pipa checks paths, file identity, type, count, and size before sending them. Outgoing limits are 10 files and 100 MB per file or response. If file delivery fails, Pipa retries the summary without files. Attached servers on non-loopback hosts return inline text instead.

Attached v2 servers may need `BUN_JSC_maxRegExpStackSize=536870912` in the **server process** to handle large attachments. Pipa sets this by default for v2 servers it starts, unless overridden. See [attachment guidance](docs/opencode-compatibility.md) for details.

### Access control

By default, Pipa answers human users in channels it can see, excluding DMs and external channels. Use channel and user allowlists to restrict access. `pipa init` asks for these and saves them in the config:

```json
{
  "botName": "Pipa",
  "workingDirectory": "/work",
  "slackAppToken": "xapp-...",
  "slackBotToken": "xoxb-...",
  "allowedSlackChannelIds": ["C0BSE2JTYPR"],
  "allowedSlackUserIds": ["UFWBSCZ54"],
  "allowedSlackBotIds": ["B0C6Q27E82X"]
}
```

- Human requests must pass both the channel and user allowlists. Missing or empty lists allow all otherwise eligible channels or people.
- Other bots are blocked unless listed in `allowedSlackBotIds`. Use the sender's `bot_id` (`B…`), not its app ID (`A…`) or user ID (`U…`). Bots must pass the channel list but do not need a user-list entry.
- For scripted setup, use comma-separated `PIPA_ALLOWED_CHANNEL_IDS`, `PIPA_ALLOWED_USER_IDS`, and `PIPA_ALLOWED_BOT_IDS`.
- Restart Pipa after editing the config. Access is checked again for each turn, interaction, and delivery.

#### Mention-only mode

Set `mentionOnly` to `true` to require an @-mention for every turn, even in an existing thread:

```json
{
  "mentionOnly": true
}
```

`pipa init` asks for this. For scripted setup, use `PIPA_MENTION_ONLY` (`1`, `true`, or `yes`). Missing or `false` keeps thread-following on. Routines are unaffected.

#### Find the sender's bot ID

Open the **sender app** at [Slack Apps](https://api.slack.com/apps). Under **OAuth & Permissions**, get its installed Bot User OAuth Token. Set it locally in `SLACK_SENDER_BOT_TOKEN`, then call [Slack `auth.test`](https://docs.slack.dev/reference/methods/auth.test/):

```sh
curl --silent --show-error --request POST \
  --header "Authorization: Bearer ${SLACK_SENDER_BOT_TOKEN}" \
  https://slack.com/api/auth.test
```

Use the response's `bot_id` in `allowedSlackBotIds`. Keep the token out of config examples, shared output, and commits.

**Incoming webhooks:** use the posted message's actual `bot_id`; it may differ from `auth.test`. Read it from the event or [conversation history](https://docs.slack.dev/reference/methods/conversations.history/) with the required access and history scope.

Allowed bots still need to mention Pipa or reply in a subscribed thread. Webhooks must put the mention in `text`. Only allow bots whose messages you trust as agent requests.

### Use an existing OpenCode server

Set the server URL before starting Pipa. Pipa checks the workspace but does not start or stop that server. If it requires authentication, also set `OPENCODE_SERVER_USERNAME` and `OPENCODE_SERVER_PASSWORD`:

```sh
export PIPA_OPENCODE_ATTACH_URL=http://localhost:5555
pipa start
```

**External clients of a Managed profile:** set an explicit shared `OPENCODE_SERVER_PASSWORD` in the server/restart environment and every client. On v2, `OPENCODE_PASSWORD` takes precedence; match it or remove conflicting values. Otherwise Pipa generates a private password for each launch, and external clients cannot connect. Keep passwords private. See [OpenCode compatibility](docs/opencode-compatibility.md).

### Choosing a model

In an allowed channel, type your app's command followed by `model`: `/chopper model` for `Chopper`, or `/pipa model` when registered. Search by model name, ID, or provider. Choose a model, save, and wait for the private confirmation. Cancel leaves the setting unchanged.

The choice applies to new threads without restarting Pipa. Existing threads keep their model across replies and restarts. New routines save the current choice; existing routines keep theirs. Routines with no saved model use OpenCode's default. With no selection, new threads also use OpenCode's default. Changing this setting does not change subagents or external clients.

To use a different model from Slack, save your choice and start a new thread. The picker does not change existing threads.

The picker shows up to 100 matches; narrow your search for more. A listed model may still lack credentials or quota. Saving does not test it. Providers such as `opencode` and `openai` use separate credentials. If a provider fails, choose an available model and start a new thread, or ask your Pipa operator to reconnect it. [Connecting providers from Slack](https://github.com/lunchpaillola/pipa/issues/68) is a separate follow-up. Pipa never silently switches models.

**Multiple Slack apps:** give each a distinct command. Slack sends a shared `/pipa` command to the most recently installed app. Register that alias with only one app, and check the app name in the picker before saving.

### Upgrading an existing installation

**An npm upgrade does not update your Slack app, register commands, or grant scopes.** Mentions and thread replies still work without the model command. Do not rerun `pipa init` or replace credentials to add it.

Before upgrading, stop/drain Pipa and privately back up its profile. Keep the current OpenCode version and use the same `PIPA_HOME` as your existing installation (leave it unset for the default `~/.pipa` profile):

```sh
npm install --global @usepipa/pipa@latest
pipa --version
pipa manifest > "$HOME/pipa-slack-manifest-backup.json"
```

`pipa manifest` prints a local template without tokens. It does not change your profile or contact Slack. It is not an export of your app's current Slack settings.

1. Open your **existing app** in [Slack App Management](https://api.slack.com/apps). Back up its current manifest.
2. Merge the desired `features.slash_commands` entries and add `commands` to `oauth_config.scopes.bot`. Keep existing settings, commands, scopes, Socket Mode, and interactivity. **Do not replace a customized Slack manifest with the local template.**
3. Save and reinstall or reauthorize the same app. Keep your tokens unless Slack rotates them. If it does, update the existing local config securely.
4. Start the same stopped profile with its existing launch environment:

```sh
pipa start
```

Wait for readiness, then try the registered model command. The absence of a startup warning does not prove the command is installed. Renaming the bot in Slack does not update Pipa's `botName` or command registration; keep them aligned and restart.

To try an unpublished branch, follow the isolated test-app steps in [CONTRIBUTING.md](CONTRIBUTING.md). Never start a second Socket listener with a running installation's credentials.

### Open the local task list

With your local Socket profile already running, use `pipa task open` on the same
computer. Pipa opens a private task watchtower with task details, comments,
completed history and live, eligible OpenCode permissions, questions and forms.
The watchtower updates automatically. Use the task CLI to add, edit, reorder,
comment on and claim tasks. This view does not launch agents or dispatch work.

The view is served by the running profile on `127.0.0.1` and stops with it.
If the browser cannot open automatically, the command prints a private local
link; do not share it. The browser view fits phone-sized screens, but another
phone or computer cannot reach your host's loopback address. Remote access
to this private owner view is not provided. Opening the private link
clears it from the address bar. The tab keeps its access through reloads
without a browser cookie. The link and access expire when the profile stops.

### Open the task watchtower on another device

With the Socket profile already running, explicitly enable task sharing:

```sh
pipa task share --public
```

The command prints an OpenTunnel HTTPS URL. Open that URL on your phone or
another browser to use the same task watchtower, including its supported
permission, question and form replies. No additional login or pairing is needed.

Keep the URL private: anyone who has it can view tasks and perform eligible
task actions while sharing is active. Keep the command running and press Ctrl+C
to stop sharing. No tunnel starts by default. Sharing forwards only a separate
task UI listener, never the local owner listener, dispatch or OpenCode service.
Stopping cannot retract information already viewed or reverse accepted actions.

### Dispatch tasks in parallel

Ask your bot to dispatch the approved tasks and specify where the results should
go. The agent calls `pipa dispatch --file tasks.json` on the Pipa host, using the
running local Socket profile. The batch file can be up to 1 MiB. Each task
is a standalone prompt and Slack channel:

```json
[
  {"channel":"C123","prompt":"Check the release notes"},
  {"channel":"C456","prompt":"Draft a test checklist"}
]
```

Each task starts its own OpenCode session in the profile's working directory,
just like a routine. Each result starts a new thread in the chosen channel;
later OpenCode v2 responses go to that thread, and replies continue the session.
Approvals or forms needed before the first result appear in the destination channel.
Once the result thread opens, new approvals and forms go there.
The command returns per-task outcomes and
any result links after the batch finishes; a
delivery failure does not retry execution. Access to the local profile grants
the same local OpenCode authority as running a routine.

You can still send a manual batch in Slack using a bot mention and inline code or
a code block. The manual command uses the profile's working directory:

```text
@Pipa dispatch: [{"channel":"C123","prompt":"Check the release notes"},{"channel":"C456","prompt":"Draft a test checklist"}]
```

As with routines, a configured channel allowlist restricts destinations; an
empty list adds no filter. Slack applies the bot's normal posting permissions
when Pipa delivers the result. Reply to a result to continue the session,
mentioning the bot again if mention-only mode is enabled.

### Routines

Routines run scheduled work and send results to a channel or existing thread. Replies continue that session. Routines use the profile's directory, tools, permissions, and allowlists.
On OpenCode v2, later responses arrive in the same result thread without a Slack reply while the thread is still linked to that run's session.

Preview agent-assisted changes, check the JSON, and confirm before saving:

```sh
pipa routine create \
  --prompt "Send the daily brief" \
  --timezone America/New_York \
  --channel C0BSE2JTYPR \
  --every 1d \
  --times 05:00 \
  --preview \
  --json
```

Remove `--preview` to save. Use `--prompt-file` for exact multiline text or shell characters. Prompt files may be outside the starting folder; generated-file restrictions still apply. Use IANA timezones such as `America/New_York` or `UTC`, not `EST`.

Supported schedules:

```sh
# Every 30 minutes
pipa routine create --prompt "Check the queue" --timezone UTC --channel C0BSE2JTYPR --every 30m

# Once, five minutes from the CLI clock
pipa routine create --prompt "Follow up" --timezone UTC --channel C0BSE2JTYPR --in 5m

# Tuesday, Thursday, and Saturday at three local times
pipa routine create --prompt "Post status" --timezone America/New_York --channel C0BSE2JTYPR --every 1w --weekdays 2,4,6 --times 09:00,15:00,18:00
```

Use `pipa routine list`, `show`, `edit`, `run`, and `delete`. Pause or resume with `edit --status inactive|active`. Completed routines stay until deleted. `routine run` requests one execution without changing the schedule or status.

Routines need Socket Mode `pipa start` running and the machine awake. Missed scheduled runs are skipped. Explicit run requests survive restart, but a crash can cause repeated actions or deliveries. Managed profiles do not run routines. Use `pipa routine --help` for all options.

### Restarting Pipa

Ask Pipa to restart, or run:

```sh
pipa restart
pipa restart --status
```

Anyone allowed by Slack user and channel controls can request a restart. There is no separate approval. **Requested does not mean completed.** Check status; if failed or unconfirmed, inspect the reported phase and running instance before starting another process.

The replacement runs in the background. Use `pipa stop` to request shutdown. In Socket Mode, Pipa tries to acknowledge the Slack request with ✅ as the restart begins. The restart continues if the reaction fails or times out. The replacement posts in the same Slack thread when it is ready. Managed Mode does not connect to Slack. Pipa never stops an attached OpenCode server. If Pipa does not respond to a stop request, use the terminal or service manager that launched it.

`pipa start` recovers a confirmed stale instance lock automatically. If Pipa cannot verify ownership (including older locks that only identify a live PID), it leaves the lock alone. Pause automatic launchers and verify that no Pipa instance is running for that profile before moving `pipa.lock` or `pipa.lock.recovering` aside. Do not signal a process just because its PID appears in the lock.

Keep each Pipa profile on one host and in one PID namespace. Stop Pipa and pause its automatic launchers before upgrading or rolling back; don't run two versions against the same profile. On macOS, process start times have one-second precision, so a PID reused within the same second may still block startup; `pipa stop` won't signal that PID.

Do not chain `pipa stop` and `pipa start` inside an agent turn: stopping owned OpenCode kills that turn. OpenCode's `/instance/dispose` does not restart the server.

Use the running profile's `PIPA_HOME` (the parent of `.pipa`) for all commands. An attached server's agent needs that environment and command access to the Pipa host. Older running versions need one manual stop/start after upgrading.

## Commands

### Shared tasks (Socket profiles)

`pipa task` reads and updates the running profile's private task list. Capturing an idea puts it in Inbox; add `--status Ready` when the work is approved for pickup.

```sh
pipa task add --title "Review onboarding feedback" --status Ready
pipa task list
pipa task list --done --limit 25 --offset 0   # recent completions; next page: offset 25
pipa task claim         # next Ready task; use `claim 42` for a particular ID
pipa task comment 42 --text "Summarized the three repeated questions."
pipa task edit 42 --status Review
pipa task show 42
```

Use the ID returned by `add`, not the row number. `edit ID --position 1` moves a Ready task to the front. `edit ID --clear-result-links` removes all result links. Claiming removes it from Ready order without launching an agent. To request a revision, comment on the task and mark it Ready again; its history stays with it. The list does not create a routine, retry interrupted work or restart Pipa.

Plain `list` still returns every task. `list --done` returns only completed tasks, newest actual completion first, with a default page of 50 and a maximum of 100. Pagination uses a zero-based offset; refresh the first page when tasks change.

On the first successful task operation after upgrade, Pipa transactionally imports the profile's existing `tasks.json` into private `tasks.sqlite`. The original JSON is kept unchanged as a pre-migration snapshot and is not updated thereafter. Back up the SQLite database with Pipa stopped before recovery or downgrade; the old JSON does not contain later task changes. A failed import leaves the original snapshot intact and can be retried after its cause is corrected. Do not remove the database to retry an ordinary task failure.

When a Pipa agent runs a task command, it uses its supplied run reference so the task records its OpenCode session. A manual CLI claim is attributed to the profile owner. This is provenance within a trusted local profile, not isolation between processes running as the same user.

```text
pipa init       Configure Slack and the local working directory
pipa start      Start the configured Slack runtime
pipa stop       Stop the running local Pipa process
pipa restart [--channel <id> [--thread <ts>]]  Request a restart
pipa restart --status  Check the latest restart
pipa routine    Create and manage local scheduled routines
pipa task       Capture, order, claim and update shared tasks
pipa manifest   Print the current local Slack manifest template for an existing profile
pipa --version  Print the installed version
```

## Development

```sh
npm ci
npm test
npm run test:pack
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR. The [testing guide](docs/pipa-testing.md) covers real OpenCode and Slack checks, isolated test profiles, and cleanup. The [repository overview](docs/repository-overview.md) explains the code.

## Releases

Pipa follows [Semantic Versioning](https://semver.org/). Release notes are published on [GitHub Releases](https://github.com/lunchpaillola/pipa/releases).

## License

Licensed under the [Apache License 2.0](LICENSE).
