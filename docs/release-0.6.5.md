# Pipa 0.6.5: Rich Slack replies

Start a Slack request with `Rich reply:` to ask Pipa for a native card with key fields, tables, or charts. For example, try `@Pipa Rich reply: compare our launch options and recommend what to do next`. Pipa chooses the layout based on the request. No new Slack permissions are needed.

Ordinary replies still use Markdown. If the answer includes source links or the card cannot render, Pipa sends the Markdown answer instead.

## Upgrade from 0.6.4

1. Pause automatic launchers and stop the existing instance. Wait for it to exit before changing versions.
2. Once 0.6.5 is published on npm, run `npm install -g @usepipa/pipa@0.6.5` and confirm `pipa --version` reports `0.6.5`.
3. Start Pipa with the same profile. Check an ordinary Slack reply and a `Rich reply:` request before resuming normal use.

To roll back, stop Pipa, reinstall `@usepipa/pipa@0.6.4`, and start it with the same profile.

## Verification

[PR #88](https://github.com/lunchpaillola/pipa/pull/88) was tested in isolated Slack with OpenCode v2.2.5. The smoke used scripted responses to verify card rendering, source-link preservation, and ordinary Markdown delivery. It did not test production model behavior or a production upgrade.
