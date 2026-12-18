# Pipa 0.8.0-beta.2

## Highlights

Send a native Slack voice note, with or without a caption, in a thread Pipa already follows. Pipa transcribes it on the host and sends the transcript and any caption to OpenCode, not the audio. If the default Whisper model is missing, Pipa posts a heads-up, downloads and verifies the model, and transcribes the same clip. The 10 MiB limit still applies to files forwarded to OpenCode, not to native voice notes.

Use your app's existing named slash command with `voice` (for example, `/chopper voice`) to toggle optional spoken replies for that channel. Turning them on requires Slack to accept a private notice that Pipa sends reply text to Microsoft using unofficial Edge TTS; there is no second confirmation. The setting starts off and resets when Pipa stops. Pipa posts text first, so it stays available if the MP3 can't be generated or uploaded. Microsoft receives only the assistant's reply text for synthesis, not the original audio or a separate transcript. Standalone typed requests stay text-only. See [PR #109](https://github.com/lunchpaillola/pipa/pull/109).

## Install and upgrade

Once published, this prerelease is available on npm’s `beta` channel. Install the exact version on Node.js 22.13 or later:

```sh
npm install -g @usepipa/pipa@0.8.0-beta.2
pipa --version
```

Make `ffmpeg` and the Python `whisper` CLI available on Pipa's `PATH` for transcription. The first download needs internet access and a writable profile cache. To skip the download, set `PIPA_WHISPER_MODEL` to the absolute path of a readable, trusted local Whisper checkpoint. For optional spoken replies, provide the unofficial `edge-tts` CLI (version `7.4.2`) on Pipa's `PATH`; synthesis requires internet access.

Use your existing Slack app and profile: the bot needs access to the channel, `files:read` to download voice notes, and `files:write` to upload spoken replies. The named slash command must already be registered with the `commands` scope.

## Verification and limitations

[PR #109](https://github.com/lunchpaillola/pipa/pull/109) records real Slack voice QA on macOS with OpenCode v2.2.5 at feature commit `824e929`, where 632 unit tests and PR CI also passed. That evidence predates the automatic model download and Edge TTS changes and does not qualify them or the release. Overlapping turns were not tested.

Maintainers: publish only to `beta`, leaving `latest` unchanged, after this PR merges and publication is separately authorized.
