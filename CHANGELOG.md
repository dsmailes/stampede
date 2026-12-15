# Changelog

All notable changes to Stampede are documented here. This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-12-15

### Added

- The Herdr.app dashboard spots git's "Operation not permitted" error in Leader and worker terminals, which means the Herdr terminal holder has lost disk access, and explains it so agents stop treating it as their own sandbox. It posts one desktop notification per terminal, plus a Leader notice or a task-card line. Each gives the workaround (`hc exec git -C <folder> <command>`) and the steps to fix it: stop and start the core, relaunch the unfinished tasks, then start the Leader again in its tab.
- A **Relaunch all** dashboard button, shown when two or more unfinished tasks can be relaunched. It relaunches each one in its existing worktree, as each task's own Relaunch button does.

## [0.5.0] - 2026-12-14

### Added

- Optional task `needs` field (array of plan-level resource names) so tasks needing the same concrete resource value wait and run one after the other; unknown names are rejected during plan validation. See [docs/resources.md](docs/resources.md).
- Integer range values in plan `resources` (such as `"3001-3009"`, inclusive, at most 64 values) that assign each task listing the range in `needs` its own value for `{{resource:NAME}}` placeholders.

### Changed

- Any resource value shaped like `A-B` (integers separated by a hyphen) is now treated as a range and validated (start no greater than end, at most 64 values), so values like `2024-01` or `1-100` are rejected even if no task needs them and plans that used them as plain strings must change them.

## [0.4.0] - 2026-11-27

### Added

- The Herdr.app dashboard checks disk space before dispatch for `/`, `/tmp`, the worker repository and up to eight extra paths listed in `.stampede/disk-paths.local`. It warns below 25 GiB and holds new rounds below 15 GiB.
- The Herdr.app dashboard queues a worker completion summary for the Leader. It sends once Herdr Core reports the Leader is idle and posts a desktop notification if the Leader is marked done. A refused send is retried up to four attempts in all; a send that may already have been typed is never repeated automatically.

### Changed

- New worker and integration worktrees stay on the repository's volume. Existing checkouts can still be reused for worker relaunches.
- The quickstart lists Node.js 22.13+ and the platforms and harnesses with documented live validation.

## [0.3.0] - 2026-11-18

### Added

- Optional task `ticket` field, shown on the dashboard and in worker prompts.
- "Balance harnesses" setup setting (default on): the dashboard shows a note when one harness has more than half of a plan of 3 or more tasks. It warns only and never reassigns tasks.
- `stampede-lease`, a self-contained POSIX script shipped in the mod (`bin/stampede-lease`) that runs a command under a host-wide lock (`<root>/<name>.lease/`), reclaims locks from dead processes, and lists held locks with `--status`. See [docs/resources.md](docs/resources.md).
- Optional plan field `resources` (name → value) with `{{resource:NAME}}` placeholders in task titles and requests, substituted during plan validation.
- A yellow dashboard notice when another live run in a different space uses the same resource, and a header line listing the run's resources. It warns only and never holds dispatch.

### Changed

- When a task or round finishes, the Leader reports the result and recommends one concrete next step with a brief reason. This guidance applies to newly started or adopted Leaders.
- The Leader prompts mention task tickets and keeping a documented tracker current.
- The Leader prompts in the Herdr mod and the CLI tell the Leader to assign harnesses by fit, spread the work, not favour its own harness, and give a one-line reason for each assignment.
- The Leader prompts ask the Leader to list the exclusive resources the repository documents in the plan's `resources` and never to choose one because it is free or running.
- When a run has resources, worker prompts (dispatch, relaunch and failover) list them and give the `stampede-lease` command to run each command that uses one under its lock.
- The Leader prompts' format example now uses a worker other than the Leader's harness where one exists; the CLI example no longer pairs it with a fixed model and fallback.
- The Leader prompts say that `hc` works in Herdr.app terminals and tell the Leader to ignore `HERDR_ENV` checks (Herdr.app sets `HC_TERMINAL_ID`, not `HERDR_ENV`).

### Fixed

- Read a plan marker whose `@path` was wrapped whole onto the line after the token (the line ending at the token was left empty), instead of reporting the handoff as unreadable.

## [0.2.1] - 2026-11-14

### Fixed

- Record each worker's terminal, tab and space after launch (and repair runs that lost them), so live workers no longer show as gone, offer Relaunch, or stop holding the next plan.

## [0.2.0] - 2026-11-14

### Added

- Recognize already-dispatched plan markers before reading their files and show the "marker launched" status.
- Reopen or focus a live run dashboard with the setup view's "Show dashboard" button.
- Relaunch a failed, blocked or vanished task from the Herdr dashboard in its existing worktree and branch.
- Opt-in plan field `"concurrent": true` to dispatch alongside running workers when using worktrees and the write scopes do not overlap.
- Optional plan field `"base"` to choose the branch new worktrees start from.
- Configure a default model for each worker harness in the Herdr setup view.
- Detect provider usage and quota limits from worker terminal screens, show reset estimates, and offer controlled same-worktree failover to another harness.
- Set a plan-level `repo` for worker execution when the Leader starts outside a repository.
- Recover wrapped and previously seen plan markers, and show read progress and marker status in the Herdr dashboard.

### Changed

- Open worktree workers as tabs in the Leader's space by default, with an optional `workerPlacement: "spaces"` setting to give each worktree its own space; relaunch preserves the task's placement.
- Resolve relative `@path` markers from the Leader's folder before the run's repository.
- Capture a plan file when its marker is first seen; a file edited afterwards is refused until the marker is printed again.
- The dashboard header names the worker a pending plan is waiting for and since when.
- The Leader prompt explains that worktrees start from the checked-out branch (or `base`), so uncommitted work is not visible to workers.
- Choose a model and, for Codex, reasoning effort per task; select ordered fallback harnesses for each task.
- Persist task model, effort, and fallback settings in SQLite schema v3 so they survive coordinator restarts.
- Resolve worker and failover worktrees from the plan repository, with checks that prevent workers from starting in the home folder or outside a Git repository.
- Improve per-task fallback selection so each task uses its own configured order.

### Fixed

- Apply Codex reasoning effort when a task sets `effort` without a `model` (it was dropped).
- A pending plan marker that could not be read is no longer dropped silently; the dashboard issue stays until a new marker appears or a plan launches.
- A worker whose terminal is gone no longer counts as running and blocks the next plan.
- Resolve the Leader's working folder correctly when starting or adopting a run.
- Preserve plan markers when terminal output wraps or scrolls, retry candidate paths, and report screen-only reads and stalled polling clearly.
- Keep fallback harness selection scoped to the task being scheduled.

## [0.1.0] - unreleased baseline

- Coordinate multiple Herdr-supported coding harnesses through a Leader and parallel workers.
- Run workers in isolated Git worktrees, verify results against Git state and task scopes, and integrate completed work in dependency order.
- Provide a CLI/TUI coordinator and a native Herdr.app mod with setup, sign-in, and live run dashboards.
- Persist task contracts and leases in SQLite, with dependency scheduling, status reporting, crash recovery, and rate-limit cooldowns.
- Support project initialization, harness discovery, and configurable integration validation commands.

[Unreleased]: https://github.com/dsmailes/stampede/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/dsmailes/stampede/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/dsmailes/stampede/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/dsmailes/stampede/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/dsmailes/stampede/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/dsmailes/stampede/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/dsmailes/stampede/releases/tag/v0.2.0
