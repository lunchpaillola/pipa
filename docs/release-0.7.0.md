# Pipa 0.7.0

## Dispatch work in parallel

Ask Pipa to dispatch an approved batch. It starts a separate OpenCode session for each task in the profile’s working directory. Each result opens a new thread in its chosen Slack channel. Files, later OpenCode v2 responses, and follow-up replies stay in that thread.

The local `pipa dispatch --file tasks.json` command returns an outcome per task. It reports a Slack delivery failure without rerunning the task. Dispatch follows the profile’s existing channel policy.

Changes: [#91](https://github.com/lunchpaillola/pipa/pull/91).
