# Stampede (`community.stampede`)

**Stampede** is a multi-harness orchestration plugin for [Herdr](https://herdr.dev) (`>= 0.9.3`) that coordinates **any coding harness supported by Herdr** (`claude`, `codex`, `gemini`, `opencode`, `cursor`, `aider`, `amp`, `cline`, `crush`, `droid`, `goose`, `kilocode`, `kimi`, `kiro`, `openhands`, `plandex`, `qwen`, etc.) in parallel using isolated Git worktrees, git ground-truth verification, and serialized integration.

---

## Getting Started in 3 Steps

### 1. Install the Plugin in Herdr

```sh
git clone https://github.com/ogro/stampede.git
cd stampede
npm ci && npm run build
herdr plugin link "$(pwd)"
```

### 2. Run **"Start Stampede"** in Herdr

Open any repository workspace in Herdr and trigger the **Start Stampede** plugin action (or run `herdr plugin action run community.stampede open-stampede`).

Stampede opens an interactive **Stampede** tab in your workspace:
1. **Choose your Leader & Worker harnesses:** Pick which harness acts as your **Leader** (e.g., `claude`) and which harnesses run in parallel as **Workers** (e.g., `codex, gemini, opencode`). Your selection is saved automatically for next time.
2. **Sign into your harnesses inside Herdr:** If any harness needs first-run sign-in, OAuth, API key entry, or folder-trust approval, Stampede opens a focused **`Sign in: <harness>`** tab in Herdr so you can log in directly, then automatically closes the setup tab once ready. (You can also trigger **Stampede: Sign In to Harnesses** at any time.)

### 3. Plan with the Leader & Watch the Stampede Run

Once your harnesses are ready, Stampede opens a focused **`Leader (<harness>)`** tab:
- Describe what you want to build or fix in the Leader tab.
- The Leader explores the repo and proposes a parallel task breakdown with disjoint `write_scope` globs across your Worker harnesses.
- Tell the Leader you approve the plan. As soon as you approve, Stampede automatically:
  1. Spawns each Worker harness concurrently in its own isolated Git worktree (`stampede/<task-id>`).
  2. Verifies each worker's commits and `write_scope` boundaries against Git ground truth.
  3. Merges all verified worker branches in dependency order onto `stampede/integration`.

---

## Features

- **Interactive Harness Sign-In & Warmup (`login`):** Automatically installs Herdr integration hooks and opens focused Herdr tabs for any harness that needs interactive login or folder-trust approval.
- **Conversational Leader Handoff (`start` / `console`):** Discuss your goal naturally with your chosen Leader harness; once approved, the Leader emits a structured `STAMPEDE_PLAN_<token>:` handoff that launches the swarm automatically.
- **Worktree-Isolated Concurrent Execution (`run`):** Runs parallel worker harnesses in isolated Herdr worktrees on dedicated `stampede/<task-id>` branches pinned to `--base`.
- **Git Ground-Truth Verification:** Never trusts worker self-reports alone; verifies commit ancestry, clean working tree, and `write_scope` boundaries before marking any task `verified`.
- **Safe Serial Integration (`integrate`):** Merges verified branches in topological order inside an isolated integration worktree onto `stampede/integration` and enforces allowlisted argv-only validation commands (`shell: false`).
- **Crash Recovery & Stale Worker Fencing (`reconcile`, `pause`, `resume`, `stop`):** Recovers completed commits after coordinator restarts, fences expired/stalled workers before reassignment, and preserves worktrees/branches on failure or `stop`.

---

## Advanced / Scripting CLI Reference

For headless automation or scripting outside the interactive Herdr console, set `STAMPEDE_ALLOW_LOCAL_STATE=1` (or `HERDR_PLUGIN_STATE_DIR`):

| Action | Usage | Description |
|---|---|---|
| `start` / `console` | `start [--repo <path>] [--workspace <id>] [--request <text>]` | Launch the interactive Stampede setup, sign-in, Leader planning, and parallel execution console. |
| `login` | `login [--repo <path>] [--workspace <id>]` | Interactively sign into and warm up your configured harnesses in focused Herdr tabs. |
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
- [`docs/provider-compatibility.md`](docs/provider-compatibility.md) — Herdr harness compatibility matrix, rate-limit handling, and folder-trust behavior.
- [`skills/swarm-leader/SKILL.md`](skills/swarm-leader/SKILL.md) — Leader harness skill for conversational planning and orchestration.
- [`templates/AGENTS.swarm.md`](templates/AGENTS.swarm.md) — Delimited project policy template for `AGENTS.md`.
