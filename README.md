# Stampede (`community.stampede`)

**Stampede** is a multi-harness orchestration plugin for [Herdr](https://herdr.dev) (`>= 0.9.3`) that coordinates **any coding harness supported by Herdr** (`claude`, `codex`, `agy`, `gemini`, `cursor`, `opencode`, `copilot`, `cline`, `amp`, `droid`, `kiro`, `devin`, etc.) concurrently on the same repository using isolated Git worktrees, durable SQLite task leases, git ground-truth verification, and a serialized integration queue.

## Features

- **Multi-Harness DAG Planning (`plan`):** Validate task contracts (`id`, `write_scope`, `depends_on`, `acceptance_criteria`, `validation_commands`, `preferred_harness`, `required_skills`), reject cycles/missing dependencies/unsafe globs, and preview with `--dry-run`.
- **Worktree-Isolated Concurrent Execution (`run`):** Run up to `N` concurrent worker harnesses (default `2`), each in its own Herdr worktree on a dedicated `stampede/<task-id>` branch pinned to `--base`.
- **Git Ground-Truth Verification:** Never trusts worker self-reports alone; verifies commit ancestry, clean working tree, and `write_scope` boundaries before marking any task `verified`.
- **Safe Serial Integration (`integrate`):** Merges verified branches in topological order inside an isolated integration worktree onto `stampede/integration`, blocks overlapping changes across independent tasks, aborts cleanly on merge conflicts with a bounded resolution task proposal, and enforces allowlisted argv-only validation commands (`shell: false`).
- **Crash Recovery & Stale Worker Fencing (`reconcile`, `pause`, `resume`, `stop`):** Recovers completed commits after coordinator restarts, fences expired/stalled workers before reassignment, and preserves worktrees/branches on failure or `stop`.
- **Subscription- & Capability-Aware Scheduling:** Matches `required_skills` against discovered native `SKILL.md` directories, detects provider rate limits / retry-after hints, applies exponential backoff cooldowns, and fails over to permitted harnesses.

---

## Installation & Build

```sh
npm ci
npm run build   # compiles TypeScript -> dist/
npm test        # runs unit + real-git integration test suites
```

To link into Herdr for local development:

```sh
npm run build
herdr plugin link "$(pwd)"
herdr plugin list --json
```

---

## Quickstart Walkthrough (Two-Worker Flow)

For local CLI runs outside Herdr's plugin runner, set `HERDR_PLUGIN_STATE_DIR` (or `STAMPEDE_ALLOW_LOCAL_STATE=1` to use `./.stampede-state/state.db`):

### 1. Initialize Project Policy (`init`)
Inspect harness readiness, discovered skills, and preview non-destructive `AGENTS.md` / `CLAUDE.md` additions:
```sh
STAMPEDE_ALLOW_LOCAL_STATE=1 node dist/cli.js init --repo /path/to/repo
# Apply delimited policy section without overwriting existing instructions:
STAMPEDE_ALLOW_LOCAL_STATE=1 node dist/cli.js init --repo /path/to/repo --apply
```

### 2. Preview & Persist a Two-Worker Plan (`plan`)
```sh
# Preview (--dry-run persists nothing):
STAMPEDE_ALLOW_LOCAL_STATE=1 node dist/cli.js plan --dry-run --spec '[
  {"id":"task-alpha","request":"Implement alpha service","writeScope":["src/alpha/**"],"harness":"claude"},
  {"id":"task-beta","request":"Implement beta service","writeScope":["src/beta/**"],"harness":"codex"}
]'

# Persist approved plan:
STAMPEDE_ALLOW_LOCAL_STATE=1 node dist/cli.js plan --spec '[
  {"id":"task-alpha","request":"Implement alpha service","writeScope":["src/alpha/**"],"harness":"claude"},
  {"id":"task-beta","request":"Implement beta service","writeScope":["src/beta/**"],"harness":"codex"}
]'
```

### 3. Execute Workers Concurrently (`run`)
```sh
STAMPEDE_ALLOW_LOCAL_STATE=1 node dist/cli.js run --all --repo /path/to/repo --concurrency 2
```

### 4. Inspect DAG & Harness Status (`status`)
```sh
STAMPEDE_ALLOW_LOCAL_STATE=1 node dist/cli.js status --text
```

### 5. Integrate onto Dedicated Branch (`integrate`)
```sh
STAMPEDE_ALLOW_LOCAL_STATE=1 node dist/cli.js integrate \
  --repo /path/to/repo \
  --branch stampede/integration \
  --allow-cmd "npm test,npm run build" \
  --project-cmd "npm test"
```

---

## CLI Reference

| Action | Usage | Description |
|---|---|---|
| `init` | `init [--repo <path>] [--apply]` | Inspect harnesses/skills and propose or apply non-destructive `AGENTS.md` / `CLAUDE.md` policy sections. |
| `plan` | `plan (--spec <json\|file> \| --request <text> --scope <globs>) [--dry-run] [--run]` | Validate and persist one or more task contracts as a dependency DAG. |
| `run` | `run [<task-id> \| --all] [--repo <path>] [--concurrency <n>] [--stop-on-first-failure]` | Run a single ready task or up to `N` ready tasks concurrently in isolated worktrees. |
| `integrate` | `integrate [--repo <path>] [--branch <name>] [--target <branch>] [--approve] [--allow-cmd <cmds>]` | Serially merge verified tasks onto `stampede/integration` with scope, overlap, conflict, and validation gates. |
| `status` | `status [<task-id>] [--text]` | Show per-task state, DAG blockers, assigned harnesses, commits, integration queue, and harness cooldowns. |
| `pause` | `pause [--reason <text>]` | Pause new task assignments while letting active workers complete. |
| `resume` | `resume [--repo <path>] [--run]` | Reconcile crashed/timed-out workers, recover completed commits, and resume scheduling. |
| `stop` | `stop [--reason <text>]` | Fence active workers and cancel queued tasks while preserving all worktrees and branches. |

---

## Documentation

- [`docs/herdr-api-mapping.md`](docs/herdr-api-mapping.md) — Verified Herdr CLI `0.9.3` schemas, error codes, and operational behavior.
- [`docs/provider-compatibility.md`](docs/provider-compatibility.md) — Herdr harness compatibility matrix (`claude`, `codex`, `agy`, `gemini`, `cursor`, `opencode`, etc.), rate-limit handling, and folder-trust behavior.
- [`skills/swarm-leader/SKILL.md`](skills/swarm-leader/SKILL.md) — Leader harness skill for conversational planning and orchestration.
- [`templates/AGENTS.swarm.md`](templates/AGENTS.swarm.md) — Delimited project policy template for `AGENTS.md`.
