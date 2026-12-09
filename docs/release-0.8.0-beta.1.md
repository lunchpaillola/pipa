# Pipa 0.8.0-beta.1

The beta requires Node 22.13.0 or later.

- **Task list:** Open a task to read its description and comments, follow its verified Slack thread, or answer a pending native request. Recent completions and older history are available from the same list.
- **OpenTunnel:** `pipa task share --public` makes that same task UI available on another device. Anyone with the URL can use its actions, including approvals. Stop the share command to end access. Public internet connectivity and a physical second device were not tested for this release.
- **SQLite:** On first use, the task store imports the existing JSON ledger transactionally. IDs, queue order, claims, comments, history, and retained thread associations are preserved. The original JSON is a snapshot, not a mirror: reverting to beta.0 won't show subsequent SQLite changes. Back up a stopped profile before upgrading; do not run both versions against the same profile.

Changes: [task UI #104](https://github.com/lunchpaillola/pipa/pull/104), [SQLite #103](https://github.com/lunchpaillola/pipa/pull/103), [OpenTunnel #105](https://github.com/lunchpaillola/pipa/pull/105).
