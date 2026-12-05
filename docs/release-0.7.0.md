# Pipa 0.7.0

## Dispatch work in parallel

Ask Pipa to dispatch an approved batch. It starts a separate OpenCode session for each task in the profile’s working directory. Each result opens a new thread in its chosen Slack channel. Files, later OpenCode v2 responses, and follow-up replies stay in that thread.

The local `pipa dispatch --file tasks.json` command returns an outcome per task. It reports a Slack delivery failure without rerunning the task. Dispatch follows the profile’s existing channel policy.

Changes: [#91](https://github.com/lunchpaillola/pipa/pull/91).

## Clearer Slack restart acknowledgment

As a Slack-requested restart begins, Pipa tries to swap 👀 for ✅ on the exact message that requested it. The replacement posts a separate reply in the same thread when it is ready.

Changes: [#92](https://github.com/lunchpaillola/pipa/pull/92).

## Slack manifest export on demand

`pipa init` now saves your profile configuration without creating or overwriting `slack-manifest.json`. Existing manifest files are left untouched.

Use `pipa manifest` to print a fresh local Slack app template from your active profile. It contains no tokens and does not contact Slack or change your saved configuration. It is not an export of your app’s current Slack settings.

Changes: [#94](https://github.com/lunchpaillola/pipa/pull/94).

## OpenCode v1 cancellation fix

Pipa now handles late failures from cancelled OpenCode v1 requests without triggering an unhandled rejection.

Changes: [#95](https://github.com/lunchpaillola/pipa/pull/95).

## Routine updates and dispatch approvals in Slack

On OpenCode v2, later routine responses arrive in the same result thread without requiring a Slack reply, while the thread remains linked to that run. Dispatch approvals and forms appear in the destination channel before the first result, then in the result thread for subsequent requests.

Routine-run approvals and forms expire after the first response without stopping native execution. Reply to the result thread to enable controls for the continuing session.

Changes: [#96](https://github.com/lunchpaillola/pipa/pull/96).
