# Pipa 0.8.0-beta.0

This opt-in beta adds one persistent task list per local Socket profile.
Use `pipa task add --title "Review the onboarding flow"` to capture an Inbox
item. Move it to Ready when it can be picked up. Claiming records ownership;
it does not launch an agent or enable a routine.

`pipa task open` opens the same list on this computer. A native question or
permission linked to one task appears in Human Review as well as in Slack.
Answer from either surface. A task waiting for input does not block an
independent worker. Requests that cannot be matched to one task stay in Slack.
Unsent browser drafts survive in-page updates, not closing or reloading the tab.

Changes: [task CLI and storage](https://github.com/lunchpaillola/pipa/pull/100)
and [local UI and Human Review](https://github.com/lunchpaillola/pipa/pull/101).

## Trying the beta after publication

Use a separate pilot installation and profile, not the CLI running your daily
Slack bot. Pin `@usepipa/pipa@0.8.0-beta.0` for a reproducible pilot. Stable
users stay on `latest`; this release is intended only for the `beta` tag.
Try taking one real enhancement from Inbox to Ready to a recorded result.

To roll back, stop the pilot and use the previous pinned version (`0.7.0` for
a stable pilot). Back up the stopped pilot profile before changing versions.
Stable does not expose the new task list; reinstalling it does not restore or
convert task data. Do not run both versions against the same profile.
