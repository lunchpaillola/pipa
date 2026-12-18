# Pipa 0.8.0-beta.2

## Highlights

Send a native Slack voice note, with or without a caption, in a thread Pipa already follows. Pipa transcribes it on the host and sends the transcript and any caption to OpenCode. The 10 MiB limit for files sent to OpenCode does not apply to native voice notes. On macOS, use your app’s existing named slash command with `voice` (for example, `/chopper voice`) to toggle spoken replies for that channel. The setting starts off and resets when Pipa stops. When enabled, Pipa posts the text reply first, then adds audio. Standalone typed requests stay text-only. See [PR #109](https://github.com/lunchpaillola/pipa/pull/109).

## Install and upgrade

Once published, this prerelease is available on npm’s `beta` channel. Install the exact version on Node.js 22.13 or later:

```sh
npm install -g @usepipa/pipa@0.8.0-beta.2
pipa --version
```

On the Mac running Pipa, make `ffmpeg` and the Python `whisper` CLI available on Pipa’s `PATH`, and set `PIPA_WHISPER_MODEL` to the absolute path of a trusted local Whisper model file. Use your existing Slack app and profile: the bot needs access to the channel, `files:read` to download voice notes, and `files:write` to upload spoken replies. The named slash command must already be registered with the `commands` scope.

## Verification and limitations

[PR #109](https://github.com/lunchpaillola/pipa/pull/109) records real Slack voice QA on macOS with OpenCode v2.2.5 at feature commit `824e929`, where 632 unit tests and PR CI also passed. This is feature evidence from that commit, not full platform or release qualification. Overlapping turns were not tested.

Maintainers: publish only to `beta`, leaving `latest` unchanged, after this PR merges and publication is separately authorized.
