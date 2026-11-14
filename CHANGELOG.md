# Changelog

All notable changes to Stampede are documented here. This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Recognize already-dispatched plan markers before reading their files and show the "marker launched" status.
- Reopen or focus a live run dashboard with the setup view's "Show dashboard" button.
- Round 10 dispatch, relaunch, and worktree improvements (pending merge).
- Configure a default model for each worker harness in the Herdr setup view.
- Detect provider usage and quota limits from worker terminal screens, show reset estimates, and offer controlled same-worktree failover to another harness.
- Set a plan-level `repo` for worker execution when the Leader starts outside a repository.
- Recover wrapped and previously seen plan markers, and show read progress and marker status in the Herdr dashboard.

### Changed

- Resolve relative `@path` markers from the Leader's folder before the run's repository.
- Choose a model and, for Codex, reasoning effort per task; select ordered fallback harnesses for each task.
- Persist task model, effort, and fallback settings in SQLite schema v3 so they survive coordinator restarts.
- Resolve worker and failover worktrees from the plan repository, with checks that prevent workers from starting in the home folder or outside a Git repository.
- Improve per-task fallback selection so each task uses its own configured order.

### Fixed

- Resolve the Leader's working folder correctly when starting or adopting a run.
- Preserve plan markers when terminal output wraps or scrolls, retry candidate paths, and report screen-only reads and stalled polling clearly.
- Keep fallback harness selection scoped to the task being scheduled.

## [0.1.0] - unreleased baseline

- Coordinate multiple Herdr-supported coding harnesses through a Leader and parallel workers.
- Run workers in isolated Git worktrees, verify results against Git state and task scopes, and integrate completed work in dependency order.
- Provide a CLI/TUI coordinator and a native Herdr.app mod with setup, sign-in, and live run dashboards.
- Persist task contracts and leases in SQLite, with dependency scheduling, status reporting, crash recovery, and rate-limit cooldowns.
- Support project initialization, harness discovery, and configurable integration validation commands.
