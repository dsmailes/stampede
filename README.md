# Stampede (`community.stampede`)

**Stampede** is a multi-harness orchestration mod & coordinator for [Herdr](https://herdr.dev) that coordinates **any coding harness supported by Herdr** (`claude`, `codex`, `gemini`, `opencode`, `cursor`, `aider`, `amp`, `cline`, `crush`, `droid`, `goose`, `kilocode`, `kimi`, `kiro`, `openhands`, `plandex`, `qwen`, etc.) in parallel using isolated Git worktrees, git ground-truth verification, and serialized integration.

It includes both:
- **A native Herdr.app GPUI mod** ([`herdr-app/mods/stampede/`](herdr-app/mods/stampede/)) for the Herdr desktop app (`~/.config/herdr-app` + `herdr-core` / `hc`).
- **A full CLI & Herdr TUI plugin** ([`src/cli.ts`](src/cli.ts), [`herdr-plugin.toml`](herdr-plugin.toml)) backed by SQLite task leases, DAG verification, crash recovery, and rate-limit failover.

## About

Stampede accelerates software engineering workflows by coordinating fleets of AI coding agents working in parallel on the same codebase without collisions or state pollution.

Instead of locking developers into a single model, vendor, or agent CLI, Stampede leverages [Herdr](https://herdr.dev)'s multi-harness terminal platform to let teams combine any supported agent harness (`claude`, `codex`, `gemini`, `opencode`, `cursor`, `aider`, and more) into an orchestrated workflow:

- **Leader–Worker Architecture**: A designated Leader agent analyzes the repository, gathers project requirements, and formulates a structured execution plan with non-overlapping `write_scope` globs across parallel workers.
- **Git Worktree Isolation**: Each worker runs inside an isolated Git worktree (`~/.herdr/worktrees/<repo>/stampede-<task-id>`) on its own task branch. Workers can edit, test, and commit concurrently without stepping on each other's files.
- **Deterministic Ground Truth**: Tasks transition based on actual Git commits and test runs rather than LLM self-reporting. Merges are validated and sequenced onto a unified integration branch (`stampede/integration`) with clear audit trails.
- **Dual Runtime**:
  - **Herdr.app GPUI Mod**: A desktop UI with coordinator setup dialogs, space organization, and live status monitors for running tasks.
  - **Headless CLI / TUI Plugin**: Terminal-driven multi-agent orchestration backed by SQLite task leases, DAG verification, crash recovery, and rate-limit failover.

---

## Getting Started in Herdr.app (3 Steps)

### 1. Install the Stampede Mod

```sh
git clone https://github.com/dsmailes/stampede.git
cd stampede
npm ci
npm run install:herdr
```

`npm run install:herdr` compiles the project, installs [`herdr-app/mods/stampede/`](herdr-app/mods/stampede/) into `~/.config/herdr-app/mods/stampede/`, binds **`Cmd+Shift+S`** (`Ctrl+Shift+S` on Linux/Windows) in `~/.config/herdr-app/keys.json`, and adds **Start Stampede** to the Herdr command palette.

The installer mirrors the whole `herdr-app/mods/stampede/` folder, including its `lib/` modules. It skips `*.test.mjs` files and records the installed paths in `.stampede-install.json` inside the installed folder. On the next install, it removes only files listed in that manifest that are no longer in the source, plus any directories that leaves empty. Files Herdr writes into the folder itself (such as `gpui-kit.d.ts` and `jsconfig.json`) are never deleted.

**Install / upgrade:** to upgrade, pull the latest changes, run `npm run install:herdr` again, then restart Herdr.app so it loads the new mod. If an older version left a single active run, it is migrated automatically into the per-space run list on first start.

*(If you also use the legacy `herdr` terminal multiplexer, run `herdr plugin link "$(pwd)"`.)*

### 2. Open **Start Stampede** (`Cmd+Shift+S` or `Cmd+Shift+P` → **Start Stampede**)

Inside Herdr.app, press **`Cmd+Shift+S`** (or open the command palette with **`Cmd+Shift+P`** and select **Start Stampede**) to open the **Stampede — Multi-Harness Coordinator** dialog:
1. **Sign into your harnesses inside Herdr:** Click **Sign in / Open** next to any installed harness (`Claude Code`, `Codex`, `Gemini`, etc.) to open a tab in Herdr and complete login, OAuth, API key setup, or folder-trust approval.
2. **Choose your Leader & Worker harnesses:** Click **Leader** on the harness you want to plan with, and click **+ Worker** on one or more harnesses to include in your parallel worker pool. Your choices are saved automatically.

### 3. Plan with the Leader & Watch the Stampede Run

Click **Start Coordinated Stampede →** (optionally typing your goal first):
- Stampede opens a focused **`Leader (<harness>)`** tab in your space.
- Discuss what you want to build or fix with the Leader. The Leader inspects the repository in read-only mode and proposes a parallel task breakdown with disjoint `write_scope` globs across your Worker harnesses. The Leader prompt's example marker uses the reserved planId `EXAMPLE`, which Stampede never dispatches, so real plans use ids like `round-1` or `round-2`.
- Reply to approve the plan. As soon as you approve, Stampede automatically:
  1. Creates an isolated Git worktree (`~/.herdr/worktrees/<repo>/stampede-<task-id>`) on branch `stampede/<task-id>` for each task.
  2. Launches each assigned Worker harness concurrently in its own worktree space (nested under your repository in the Herdr Spaces sidebar).
  3. Lets you merge all verified worker branches onto `stampede/integration` in one click (**Integrate onto `stampede/integration`**).

---

## Worker Folder Trust

Codex, Antigravity and Claude Code ask for folder trust the first time they open a new worktree. The live coordinator panel shows a blocked worker's trust prompt inline with **Trust and continue** / **Quit** / **Open tab** buttons, and ambiguous prompts offer only **Open tab**. A desktop notification fires when a worker becomes blocked.

There is an opt-in **Auto-trust Stampede worktrees** toggle in the setup dialog, off by default; it only accepts unambiguous prompts, only for worktrees under `~/.herdr/worktrees/<repo>/`, at most twice per task, and always notifies. Codex warns that trust applies to the whole repository root and is saved, so it usually prompts once per repo. Stampede symlinks the repo's `node_modules` into new worktrees (excluded via `.git/info/exclude`) so workers can run tests.

---

## Multiple Workspaces

Stampede tracks one run per Herdr space, so you can run separate stampedes in several spaces at once.

- Each space has at most one active run (planning or running).
- If you start Stampede in a space that already has a live run, it asks before replacing it.
- Starting, replacing or ending a run only affects its own space. Runs in other spaces are never touched.

---

## Plan Handoff by File

Large plans are hard to pass inline: terminal wrapping and the agent's Markdown rendering can break the JSON (for example, by stripping backslashes). The Leader is asked to write the approved plan to a file and emit a short marker that points to it:

1. Write the plan JSON to `.stampede/plan-<planId>.json` in the repository.
2. Emit `STAMPEDE_PLAN_<token>: @.stampede/plan-<planId>.json`.

The `@path` may be relative (resolved against the repository) or absolute. Stampede only reads plan files whose real path is inside the repository or inside `~/.herdr/`. It rejects `..` escapes, symlinks that point elsewhere, unparseable JSON and the reserved `EXAMPLE` plan. `.stampede/` is in `.gitignore`, so plan files are not committed.

An inline marker still works if it fits on one screen (under about 40 lines) and contains no backslashes. If Stampede finds a marker it cannot parse, it reports it instead of silently ignoring it.

### Isolation (`isolation` plan field)

A plan may set an optional top-level `"isolation"` field. When present, it overrides the isolation mode chosen in the setup dialog:

- `"worktrees"` (the default): each task runs in its own Git worktree and branch.
- `"tabs"`: workers run as tabs in the same checkout.

This field replaces the old detection based on request wording (such as "in this same checkout" or "do not commit"). Stampede no longer guesses isolation from task text.

---

## Features

- **Native Herdr.app GPUI Dialog ([`herdr-app/mods/stampede/main.js`](herdr-app/mods/stampede/main.js)):** Visual harness discovery via `knownAgents()`, 1-click sign-in tabs, persistent Leader/Worker selection, automatic `STAMPEDE_PLAN_<token>:` detection via `hc read`, and parallel worktree space creation.
- **Interactive Terminal Console (`start` / `console` / `login`):** Full terminal setup and sign-in flow for `herdr` TUI and CLI sessions ([`src/console.ts`](src/console.ts)).
- **Worktree-Isolated Concurrent Execution (`run`):** Runs parallel worker harnesses in isolated worktrees on dedicated `stampede/<task-id>` branches pinned to `--base`.
- **Git Ground-Truth Verification:** Never trusts worker self-reports alone; verifies commit ancestry, clean working tree, and `write_scope` boundaries before marking any task `verified`.
- **Safe Serial Integration (`integrate`):** Merges verified branches in topological order inside an isolated integration worktree onto `stampede/integration` and enforces allowlisted argv-only validation commands (`shell: false`).
- **Crash Recovery & Stale Worker Fencing (`reconcile`, `pause`, `resume`, `stop`):** Recovers completed commits after coordinator restarts, fences expired/stalled workers before reassignment, and preserves worktrees/branches on failure or `stop`.

---

## CLI Reference

| Action | Usage | Description |
|---|---|---|
| `install` | `install [--app-home <path>]` | Install the native Herdr.app GPUI mod (`mods/stampede`), `Cmd+Shift+S` keybinding, and palette entry. |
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

Harness names are case-insensitive, and `antigravity` is accepted as an alias for the Herdr `agy` kind (in `--harness`, the console Leader/Worker prompts, and Leader plan `preferred_harness` values).

---

## Documentation

- [`herdr-app/RECIPE.md`](herdr-app/RECIPE.md) — Herdr.app mod specification (`herdr.dev/mods` format).
- [`docs/herdr-api-mapping.md`](docs/herdr-api-mapping.md) — Verified Herdr CLI schemas, error codes, and operational behavior.
- [`docs/provider-compatibility.md`](docs/provider-compatibility.md) — Herdr harness compatibility matrix (including harness aliases such as `antigravity` → `agy`), rate-limit handling, and folder-trust behavior.
- [`skills/swarm-leader/SKILL.md`](skills/swarm-leader/SKILL.md) — Leader harness skill for conversational planning and orchestration.
- [`templates/AGENTS.swarm.md`](templates/AGENTS.swarm.md) — Delimited project policy template for `AGENTS.md`.

---

## License

This project is licensed under the [MIT License](LICENSE).
