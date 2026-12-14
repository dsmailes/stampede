# Stampede (`community.stampede`)

**Stampede** is a multi-harness orchestration mod & coordinator for [Herdr](https://herdr.dev) that coordinates **any coding harness supported by Herdr** (`claude`, `codex`, `gemini`, `opencode`, `cursor`, `aider`, `amp`, `cline`, `crush`, `droid`, `goose`, `kilocode`, `kimi`, `kiro`, `openhands`, `plandex`, `qwen`, etc.) in parallel using isolated Git worktrees, git ground-truth verification, and serialized integration.

It includes both:
- **A native Herdr.app GPUI mod** ([`herdr-app/mods/stampede/`](herdr-app/mods/stampede/)) for the Herdr desktop app (`~/.config/herdr-app` + `herdr-core` / `hc`).
- **A full CLI & Herdr TUI plugin** ([`src/cli.ts`](src/cli.ts), [`herdr-plugin.toml`](herdr-plugin.toml)) backed by SQLite task leases, DAG verification, crash recovery, and rate-limit failover.

## About

Stampede accelerates software engineering workflows by coordinating fleets of AI coding agents working in parallel on the same codebase without collisions or state pollution.

Instead of locking developers into a single model, vendor, or agent CLI, Stampede leverages [Herdr](https://herdr.dev)'s multi-harness terminal platform to let teams combine any supported agent harness (`claude`, `codex`, `gemini`, `opencode`, `cursor`, `aider`, and more) into an orchestrated workflow:

- **Leader–Worker Architecture**: A designated Leader agent analyzes the repository, gathers project requirements, and formulates a structured execution plan with non-overlapping `write_scope` globs across parallel workers.
- **Git Worktree Isolation**: Each worker runs inside an isolated Git worktree on its own task branch (branching from the checked-out branch or the plan's `"base"` branch). New worktrees are created beside the repository under `.stampede-worktrees/<repo>/` on the same volume. Workers can edit, test, and commit concurrently without stepping on each other's files. Because worktrees branch from committed git history, uncommitted work in the main checkout is not visible to workers; commit any work you want workers to see.
- **Deterministic Ground Truth**: Tasks transition based on actual Git commits and test runs rather than LLM self-reporting. Merges are validated and sequenced onto a unified integration branch (`stampede/integration`) with clear audit trails.
- **Dual Runtime**:
  - **Herdr.app GPUI Mod**: A desktop UI with coordinator setup dialogs, space organization, and live status monitors for running tasks.
  - **Headless CLI / TUI Plugin**: Terminal-driven multi-agent orchestration backed by SQLite task leases, DAG verification, crash recovery, and rate-limit failover.

### Architecture

```mermaid
flowchart TD
    User["User"] <-->|"goal & approval"| Leader["Leader harness"]
    Leader --> Marker["Plan marker (STAMPEDE_PLAN_#lt;token#gt;)"]
    Marker --> Coord["Stampede mod / CLI coordinator"]
    subgraph Worktrees["Per-task worktrees (stampede/#lt;task-id#gt; branches)"]
        direction LR
        W1["Claude worker"]
        W2["Codex worker"]
        W3["Antigravity worker"]
    end
    Coord -->|"dispatch"| Worktrees
    Worktrees -->|"commits"| Verify["Git ground-truth verification"]
    Verify -->|"serial integration"| Integrate["stampede/integration"]
```

### Round Lifecycle

```mermaid
sequenceDiagram
    actor User
    participant Leader as Leader harness
    participant Coord as Stampede coordinator
    participant Workers as Workers (worktrees)
    participant Git as Git repo

    Leader->>User: Propose plan (tasks & write_scope)
    User->>Leader: Approve plan
    Leader->>Coord: Emit plan marker (file or inline)
    Coord->>Workers: Create stampede/#lt;task-id#gt; worktrees & dispatch
    Workers->>Git: Edit, test, and commit on task branches
    Workers-->>Coord: Workers settle (done / settled idle)
    Coord->>Leader: Completion handoff (when Leader is idle)
    Leader->>Git: Verify commits, clean tree, write_scope & tests
    Coord->>Git: Serially integrate onto stampede/integration
```

---

## Getting Started in Herdr.app (3 Steps)

Before dispatching a round, Stampede checks free space on the worker machine for `/`, `/tmp`, and the worker repository. To check more volumes, add their existing absolute directory paths to `.stampede/disk-paths.local` in the main checkout, one per line. Lines that are not absolute paths are ignored, and only the first eight paths are checked. Keep this machine-specific file local. The dashboard warns below 25 GiB, and an approved round waits if a checked volume has less than 15 GiB free. Stampede checks again automatically. If a path cannot be measured, the dashboard reports it as a warning.

### 1. Install the Stampede Mod

Install Git, Node.js 22.13 or newer (with npm), Herdr.app, and the coding harnesses you want to use. Stampede has been tested live on macOS with Claude Code, Codex CLI, and Antigravity CLI. Other Herdr harnesses use the generic adapter. Linux and Windows have no documented live validation. See the [provider compatibility matrix](docs/provider-compatibility.md) for details.

```sh
git clone https://github.com/dsmailes/stampede.git
cd stampede
npm ci
npm run install:herdr
```

`npm run install:herdr` compiles the project, installs [`herdr-app/mods/stampede/`](herdr-app/mods/stampede/) into `~/.config/herdr-app/mods/stampede/`, binds **`Cmd+Shift+S`** (`Ctrl+Shift+S` on Linux/Windows) in `~/.config/herdr-app/keys.json`, and adds **Start Stampede** to the Herdr command palette.

The installer mirrors the whole `herdr-app/mods/stampede/` folder, including its `lib/` modules. It skips `*.test.mjs` files and records the installed paths in `.stampede-install.json` inside the installed folder. On the next install, it removes only files listed in that manifest that are no longer in the source, plus any directories that leaves empty. Files Herdr writes into the folder itself (such as `gpui-kit.d.ts` and `jsconfig.json`) are never deleted.

**Install / upgrade:** to upgrade, pull the latest changes, run `npm run install:herdr` again, then restart Herdr.app so it loads the new mod. If an older version left a single active run, it is migrated automatically into the per-space run list on first start. If you have an active run in a space, press **`Cmd+Shift+S`** and click **Show dashboard** in the setup dialog to reopen or reload its coordinator dashboard.

*(If you also use the legacy `herdr` terminal multiplexer, run `herdr plugin link "$(pwd)"`.)*

### 2. Open **Start Stampede** (`Cmd+Shift+S` or `Cmd+Shift+P` → **Start Stampede**)

Inside Herdr.app, press **`Cmd+Shift+S`** (or open the command palette with **`Cmd+Shift+P`** and select **Start Stampede**) to open the **Stampede — Multi-Harness Coordinator** dialog:
1. **Sign into your harnesses inside Herdr:** Click **Sign in / Open** next to any installed harness (`Claude Code`, `Codex`, `Gemini`, etc.) to open a tab in Herdr and complete login, OAuth, API key setup, or folder-trust approval.
2. **Choose your Leader & Worker harnesses:** Click **Leader** on the harness you want to plan with, and click **+ Worker** on one or more harnesses to include in your parallel worker pool. Your choices are saved automatically.
3. **Repository and Leader folder status:** Under the repo line, the setup view shows the folder the Leader will open in. When that folder is not a git repository (such as when launching from your home folder `~`), a yellow warning line alerts:
   > `<folder> is not a git repository. Workers will not start until the plan sets "repo".`
   Starting is still allowed (you can plan anywhere), but Stampede automatically appends an instruction to the Leader prompt: `Your folder <folder> is not a git repository: put "repo": "<absolute repo path>" in every plan.` This ensures the Leader includes `"repo"` in every plan so workers know where to launch.
4. **Reopening a live dashboard ("Show dashboard"):** When the current space already has an active run (in the `planning` or `running` phase), a **Show dashboard** button appears near the top of the setup dialog. Clicking it focuses the existing dashboard pane if already open, or splits the space right of the Leader's pane to reopen the dashboard (or opens a new tab if the Leader pane was closed). Use this whenever you need to reopen or reload a run's dashboard, such as after reinstalling or upgrading the mod, or if the dashboard pane was closed. (Do not rely on `Cmd+Shift+S` alone to restore the dashboard, as `Cmd+Shift+S` opens the setup dialog.)

### 3. Plan with the Leader & Watch the Stampede Run

Click **Start Coordinated Stampede →** (optionally typing your goal first):
- Stampede opens a focused **`Leader (<harness>)`** tab in your space.
- Discuss what you want to build or fix with the Leader. The Leader inspects the repository in read-only mode and proposes a parallel task breakdown with disjoint `write_scope` globs across your Worker harnesses. The Leader prompt's example marker uses the reserved planId `EXAMPLE`, which Stampede never dispatches, so real plans use ids like `round-1` or `round-2`.
- Reply to approve the plan. As soon as you approve, Stampede automatically:
  1. Creates an isolated Git worktree on branch `stampede/<task-id>` for each task (branching from the checked-out branch or the plan's `"base"` branch). For a checkout at `/path/to/projects/my-repo`, new worktrees go under `/path/to/projects/.stampede-worktrees/my-repo/`. If that location is unavailable or on a different volume, Stampede refuses to create the worktree. A worktree already at that path that belongs to this repository and is on the task branch is reused. Integration worktrees follow the same rule.
  2. Launches each assigned Worker harness concurrently in its own worktree space (nested under your repository in the Herdr Spaces sidebar).
  3. Lets you merge all verified worker branches onto `stampede/integration` in one click (**Integrate onto `stampede/integration`**).

---

## Worker Folder Trust & Repository Safety

Codex, Antigravity and Claude Code ask for folder trust the first time they open a new worktree. The live coordinator panel shows a blocked worker's trust prompt inline with **Trust and continue** / **Quit** / **Open tab** buttons, and ambiguous prompts offer only **Open tab**. A desktop notification fires when a worker becomes blocked.

There is an opt-in **Auto-trust Stampede worktrees** toggle in the setup dialog, off by default; it only accepts unambiguous prompts for Stampede-managed worktrees, at most twice per task, and always notifies. Codex warns that trust applies to the whole repository root and is saved, so it usually prompts once per repo. Stampede symlinks the repo's `node_modules` into new worktrees (excluded via `.git/info/exclude`) so workers can run tests.

Existing worktrees under `~/.herdr/worktrees/` stay where they are. Relaunch can reuse an existing worker checkout. If it has to recreate the checkout, it uses the repository volume. If an older checkout already holds `stampede/integration`, preserve its work and remove that checkout with Git before creating the new integration worktree.

### Repository Safety Rules (No Workers in Home)

Stampede enforces a strict repository boundary: **a worker never launches outside a git repository and never in the user's home folder (`~`).**

- **Leader outside a git repository:** If the Leader runs in a folder that is not a git repository (such as `~` or an arbitrary non-repo directory) and the plan has no `"repo"` field, Stampede will **not** dispatch any workers and will **not** mark the plan dispatched. The coordinator dashboard explains the issue (`Leader folder <folder> is not a git repository; add "repo" to the plan`), notifies once, and waits for a plan specifying `"repo"`. Re-emitting the plan with `"repo"` will immediately start dispatching.
- **Home folder protection:** Even if a home directory is configured as a git repository, Stampede explicitly refuses to launch workers in the user's home directory. Auto-trust will never accept folder trust for `~`.
- **Worktree creation error isolation:** If `git worktree add` fails for an individual task (for example, if a branch name conflict occurs), Stampede never falls back to opening a space in the home folder. Instead, it marks **only that task blocked**, displays the first line of the git error directly on its dashboard row, notifies once, and continues dispatching the other tasks in the plan.
- **Failover safety:** Usage-limit failovers also adhere to this rule: a replacement harness is never opened in the home folder or in a non-existent worktree path. If it would, Stampede shows `no fallback available` with the reason instead.

---

## Multiple Workspaces

Stampede tracks one run per Herdr space, so you can run separate stampedes in several spaces at once.

- Each space has at most one active run (planning or running).
- If you start Stampede in a space that already has a live run, it asks before replacing it.
- To reopen or reload the dashboard for an existing run in the current space without replacing it, press **`Cmd+Shift+S`** and click **Show dashboard** in the setup dialog.
- Starting, replacing or ending a run only affects its own space. Runs in other spaces are never touched.

---

## Resources & Locks

Two runs in different spaces must not share a simulator, emulator, port or test database. A plan can name the ones it uses in a top-level `resources` object and refer to them in task text as `{{resource:NAME}}`:

```json
"resources": { "simulator": "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E", "port": "3001-3009" }
```

- **Task `needs`:** A task can list plan-level resource names in an optional `"needs"` array (for example `"needs": ["simulator", "port"]`). Two tasks needing the same concrete resource value never run at the same time: the later one waits and starts when the first finishes. Unknown resource names fail plan validation. Plans without `needs` behave as before.
- **Resource ranges:** A resource value like `"3001-3009"` (inclusive integers, at most 64 values) gives each task that needs it its own value, and `{{resource:NAME}}` resolves to that task's value. A task that uses a range placeholder must list the range in `needs`.

Stampede substitutes the values during validation, lists them in every worker prompt, and tells workers to run each command that uses one under a host-wide lock with the bundled `stampede-lease` script (`sh ~/.config/herdr-app/mods/stampede/bin/stampede-lease --root <root> simulator-<UDID> -- <command>`). Locks live in `$STAMPEDE_LEASE_ROOT`, else the setup's `leaseRoot`, else `~/.herdr/leases`. If another live run in a different space uses the same resource, the dashboard shows a yellow notice; it warns only. Stampede never picks, boots or stops a resource: the repository defines what its resources are and how to start and stop them. See [`docs/resources.md`](docs/resources.md).

---

## Plan Handoff by File

Large plans are hard to pass inline: terminal wrapping and the agent's Markdown rendering can break the JSON (for example, by stripping backslashes). The Leader is asked to write the approved plan to a file and emit a short marker that points to it:

1. Write the plan JSON to `.stampede/plan-<planId>.json` in the repository (or an absolute path).
2. Emit `STAMPEDE_PLAN_<token>: @.stampede/plan-<planId>.json`.

The `@path` may be relative or absolute:
- **Resolution order:** Relative `@path` markers are resolved against the **Leader's own folder** (the Leader terminal's working directory) first, and then against the **run's repository** (`run.repo`).
- **Recommended marker path:** We recommend writing plans to `@.stampede/plan-<planId>.json` inside the repository or using an absolute path. The `.stampede/` directory is in `.gitignore`, so plan files remain untracked.
- **Safety checks:** Stampede only reads plan files whose real path resolves inside the Leader's folder, inside the repository, or inside `~/.herdr/`. When the Leader runs in `~`, relative paths are only allowed if they resolve inside `~/.herdr/` (never arbitrary files under `~`). It rejects `..` escapes, symlinks that point outside allowed locations, unparseable JSON, and the reserved `EXAMPLE` plan.

An inline marker still works if it fits on one screen (under about 40 lines) and contains no backslashes. If Stampede finds a marker it cannot parse, it reports it instead of silently ignoring it. If a marker is not being picked up or dispatched, see [Plan marker not picked up](#plan-marker-not-picked-up) in Troubleshooting.

### Repository (`repo` plan field)

A plan may set an optional top-level `"repo"` field specifying the absolute path of the git repository workers should work in:

- **Type & Constraints:** Must be an absolute POSIX path (starts with `/`), max 1024 characters, no `..` segments, no whitespace-only; trailing slashes are automatically stripped.
- **Precedence:** When specified, `plan.repo` wins over the Leader's folder (`run.repo`).
- **Validation:** Must point to a valid git repository (resolving to the root of the main checkout). If the path is not a git repository or equals the user's home folder (`~`), Stampede reports a plan validation error and blocks worker dispatch.
- **When required:** Required whenever the Leader was started or adopted outside a git repository (such as in `~`).
- **Safe re-emission:** If the Leader's folder is not a git repository and `"repo"` is omitted, Stampede does not dispatch workers, does not mark the plan dispatched, and displays the reason on the coordinator dashboard (`Leader folder <folder> is not a git repository; add "repo" to the plan`). Prompting the Leader to re-emit the plan with `"repo"` will immediately validate the repository and dispatch the workers.

### Isolation (`isolation` plan field)

A plan may set an optional top-level `"isolation"` field. When present, it overrides the isolation mode chosen in the setup dialog:

- `"worktrees"` (the default): each task runs in its own Git worktree and branch.
- `"tabs"`: workers run as tabs in the same checkout.

This field replaces the old detection based on request wording (such as "in this same checkout" or "do not commit"). Stampede no longer guesses isolation from task text.

### Worker Placement (`workerPlacement` plan field)

A plan may set an optional top-level `"workerPlacement"` string field (`"tabs"` or `"spaces"`) controlling how worktree workers open in Herdr:

- `"tabs"` (the default): worktree workers open as separate tabs inside the run's / Leader's space, each running in its own task worktree folder. This avoids cluttering the Herdr sidebar with multiple one-off spaces. If the Leader's space is no longer open when dispatching, Stampede falls back to opening a dedicated space and warns.
- `"spaces"`: worktree workers each open in their own dedicated Herdr space (one space per worktree).

Unknown values cause a plan validation issue. The placement is stored per task at dispatch time so that relaunching a task preserves its initial placement:
- For `"tabs"`: reopens as a tab in the run's space if still alive, else in the task's prior space if alive, else falls back to a new space.
- For `"spaces"`: reopens in a dedicated space.

> [!NOTE]
> Same-checkout isolation (`"isolation": "tabs"`) always runs workers as tabs in the run's space regardless of `workerPlacement`.

### Worktree Base Branch (`base` plan field)

A plan may set an optional top-level `"base"` string field specifying the local branch that worker worktrees branch from:

- **Default:** When omitted, worktrees branch from the repository's currently checked-out branch (`git rev-parse --abbrev-ref HEAD`).
- **Validation:** Must be a valid local git branch name (verified via `git rev-parse --verify refs/heads/<base>`). If the branch does not exist locally or the name is invalid, Stampede refuses dispatch with a marker issue on the coordinator dashboard (similar to a `"repo"` refusal).
- **Uncommitted work visibility:** Because Git worktrees branch from committed git history (either the checked-out branch or `"base"`), **uncommitted work in the main checkout is not visible to workers**. Always commit any changes you want workers to see or build upon before dispatching tasks.

### Concurrent Plan Execution (`concurrent` plan field)

A plan may set an optional top-level `"concurrent": true` boolean field (default: `false`):

- **Default worker guard:** By default, Stampede prevents a new plan from dispatching while any workers from prior rounds are still running.
- **Concurrent execution:** When `"concurrent": true` is set, Stampede permits dispatching while prior workers are still running, provided two safety conditions are met:
  1. The plan resolves to `"worktrees"` isolation (concurrent execution is not supported with `"tabs"` isolation in the same checkout).
  2. The `write_scope` glob patterns of the new tasks do not overlap with the `write_scope` of any still-running task from previous rounds (verified using the existing write-scope overlap check).
- **Waiting with clear reasons:** If scopes overlap or isolation is not worktrees, Stampede holds dispatch and explains why in the dashboard header:
  - `"waiting: write scope overlaps <task>"`
  - `"waiting: concurrent needs worktrees"`
- **Dashboard continuity:** Still-running tasks from the previous round remain in `run.tasks` and run history, so their rows remain visible in the dashboard alongside newly dispatched tasks.

### Plan File Snapshots & Immutability

When a file marker is used (e.g. `@.stampede/plan-<planId>.json`):

- **Snapshot on discovery:** When Stampede first detects a file marker, it immediately resolves the plan file and records a content hash (FNV-1a).
- **Dispatch verification:** At dispatch time, Stampede re-reads the file to verify that the content hash matches.
- **Modification detection:** If the plan file was modified on disk after the marker was posted, dispatch is refused, the pending marker is cleared, and the dashboard displays an issue: `Plan file changed after the marker was posted; print the marker again`.
- **Updating a plan:** To apply edits made after posting, have the Leader (or user) emit the marker again. Stampede captures the updated content hash and proceeds with dispatch.
- **Inline markers:** Single-line inline markers (`STAMPEDE_PLAN_<token>: {...}`) are inherently immutable.

### Per-Task Model, Effort & Fallback Fields

Each task in a plan can optionally specify model selection, reasoning effort, and fallback harnesses:

- **`model`** *(optional string)*: Model ID or alias for the task's assigned harness (e.g. `sonnet`, `opus`, `haiku`, `gpt-5-codex`, `gpt-5`). Must match `/^[A-Za-z0-9._:\/-]{1,80}$/` (1 to 80 characters, alphanumeric plus `._:/-`, no spaces or shell metacharacters). When omitted or empty, the harness default (or run-level default) is used. Invalid values cause plan validation errors.
- **`effort`** *(optional string, Codex only)*: Reasoning effort level, one of `"low"`, `"medium"`, or `"high"`. Applies to Codex whether or not an explicit `model` is specified; when `model` is omitted, Codex launches with `-c model_reasoning_effort=<effort>` using its default model. Ignored for other harnesses.
- **`fallback`** *(optional array of strings)*: Ordered list of alternative harnesses to try if the preferred harness hits a usage or quota limit (e.g. `["codex", "agy"]`). Harness aliases are normalized (`antigravity` → `agy`), with duplicates and the preferred harness itself automatically removed.
- **`ticket`** *(optional string)*: A card or issue reference, such as `fizzy:187` or a URL. After trimming, it must be a single-line string of at most 200 characters. When set, it is shown on the dashboard task row and passed to the worker in its instructions. Stampede never calls a tracker or stores tracker credentials.
- **`needs`** *(optional array of strings)*: Plan-level resource names from `resources` that the task uses. Tasks needing the same concrete resource value wait and run one after the other; range resources (such as `"3001-3009"`, inclusive, at most 64 values) assign each task its own value for `{{resource:NAME}}`. Unknown names and range placeholders missing from `needs` fail plan validation. See [`docs/resources.md`](docs/resources.md).

#### Issue trackers

When the repository documents an issue tracker, the Leader is instructed to give each task its ticket and keep the tracker current when a round is dispatched and when it is merged. For example, a repository may use a Fizzy board through the Fizzy skill. A tracker CLI may need its own login to work from repositories outside your home folder.

#### Single-Line Inline Marker Example

The Leader emits the approved plan on a single line at the end of the confirmation message:

```text
STAMPEDE_PLAN_7b82f1c0: {"planId":"round-1","repo":"/path/to/your/repo","title":"Auth & Dashboard Tasks","approvedByUser":true,"tasks":[{"id":"auth-api","title":"Auth backend","request":"Implement JWT auth routes in src/auth","write_scope":["src/auth/**"],"depends_on":[],"preferred_harness":"claude","model":"sonnet","fallback":["codex","agy"]},{"id":"metrics-ui","title":"Metrics dashboard UI","request":"Build metrics dashboard component in src/ui","write_scope":["src/ui/**"],"depends_on":[],"preferred_harness":"codex","model":"gpt-5-codex","effort":"high","fallback":["claude"]}]}
```

*(Never use the reserved `planId: "EXAMPLE"`, which Stampede ignores. Note that the optional top-level `"repo"` field specifies the absolute path to the target git repository and is required when the Leader is running outside a git repository.)*

#### File Handoff Example

For larger plans, the Leader writes `.stampede/plan-round-1.json` and emits the file reference:

```text
STAMPEDE_PLAN_7b82f1c0: @.stampede/plan-round-1.json
```

*(If the coordinator does not pick up or dispatch your plan marker, see [Plan marker not picked up](#plan-marker-not-picked-up).)*

---

## Choosing Harnesses

Stampede does not favour any harness, and the Leader is asked not to either:

- **Leader prompt:** the Leader is told to assign harnesses by fit, spread the work across the selected workers, not favour its own harness, and give a one-line reason for each assignment. The prompt's format example uses a worker other than the Leader's harness where one exists.
- **Balance harnesses (dashboard setting, default on):** when a plan has 3 or more tasks and one harness gets more than half of them, the dashboard shows a yellow note under the header (for example, "claude has 4 of 5 tasks; codex has none"). The note is a warning only: Stampede never reassigns tasks. Turn the setting off in the setup view to hide the note.
- **No `preferred_harness`:** tasks without one are spread round-robin across the selected workers.

---

## Model Selection, Fallback & Usage-Limit Failover

Stampede supports per-task and run-level model configuration, automatic CLI flag generation, active usage-limit detection, and safe failover to alternative harnesses.

### Harness Flag Mapping & Model Isolation

When launching a worker agent, Stampede translates the configured model and effort into harness-specific CLI arguments:

| Harness | Normalized Kind | Model Flags | Reasoning Effort Flags | Example Arguments |
|---|---|---|---|---|
| **Claude Code** | `claude` | `--model <model>` | N/A | `--model sonnet` |
| **Codex CLI** | `codex` | `-m <model>` | `-c model_reasoning_effort=<effort>` | `-m gpt-5-codex -c model_reasoning_effort=high` *(or `-c model_reasoning_effort=high` without `-m`)* |
| **Antigravity CLI** | `agy` (alias `antigravity`) | `--model <model>` | N/A (placed before `-i`) | `--model gemini-3.8-flash` |
| **Other harnesses** | Any other kind | None (warning surfaced) | N/A | *(launches with default harness flags)* |

- **Codex reasoning effort without model:** When `effort` is specified for a Codex task without setting `model`, Stampede passes `-c model_reasoning_effort=<effort>` directly, allowing Codex to run with its default model and the requested reasoning effort.

> [!IMPORTANT]
> **Fallback harnesses never inherit the original model.** Model names and reasoning parameters are provider-specific. When a task switches to a fallback harness (such as failing over from `claude` with `sonnet` to `codex`), Stampede strips the previous `model` and `effort` (`model: undefined, effort: undefined`) so the fallback agent starts cleanly on its own default configuration.

### Herdr Mod UI & Workflows

The Herdr GPUI mod (`Cmd+Shift+S`) provides visual controls for model selection and limit failover:

1. **Run-Level Default Model Chips (Setup View):**
   - In the setup dialog, each configured worker harness row features a small clickable model chip.
   - Clicking cycles through: `(default)` → a short per-harness preset list → back to `(default)`.
     - **Claude presets:** `opus`, `sonnet`, `haiku`.
     - **Codex presets:** `gpt-5-codex`, `gpt-5`.
     - **Antigravity (`agy`):** Shows `(default)` unless a custom model is typed.
   - Run defaults are persisted across sessions in shared setup (`defaultModels`).
   - **Precedence:** A task-level `model` explicitly set in the plan always overrides the run-level default.

2. **Dashboard Model Column:**
   - In the live coordinator dashboard, each worker row displays `id · harness · model` (displaying the assigned model alias or `default`).
   - If a task was switched by failover, the row clearly indicates the change: `<current-harness> (was <old-harness>)`.

3. **Usage-Limit Detection & Yellow Rows:**
   - During dashboard polling (polling idle, blocked, or done-without-commit workers at most once every 15s via `hc read --lines 40`), Stampede screens visible terminal output for provider usage, quota, or rate limits.
   - On detection, Stampede records the event in the run's limit book (`limits`), fires a desktop notification with the parsed reset time, and highlights the worker row in **yellow** with `usage limit: <harness>, resets HH:MM`.

4. **Failover Execution & Gating:**
   - **Auto-failover toggle (`autoFailover`):** Configured in the setup dialog (default: **OFF**).
   - **Manual failover:** When `autoFailover` is off, the yellow alert row displays a **`Switch to <fallback>`** button. If no non-exhausted candidate exists, it indicates `no fallback available`.
   - **Safe worktree handoff:** When failover triggers (automatically or via the switch button), Stampede:
     1. Terminates the exhausted agent in that worker's tab/terminal (`Ctrl-C` twice, then `exit`).
     2. Launches the replacement harness in the **exact same worktree and space**.
     3. Strips the original model and reasoning effort.
     4. Injects a resumption preamble into the worker prompt: informs the new agent that the previous harness hit a usage limit, instructs it to inspect `git status` and `git diff`, keep all valid work on disk, and proceed without resetting the worktree.
   - **2-switch cap:** Each task is capped at a maximum of 2 failover switches to avoid thrashing across exhausted providers.
   - **Dispatch avoidance:** Future task dispatches in subsequent rounds consult the limit book to avoid launching tasks on exhausted harnesses.

5. **Leader Usage-Limit Warning:**
   - If the Leader agent terminal hits a usage limit, the dashboard displays a prominent red banner: `Leader hit usage limit, resets HH:MM` and notifies once.
   - The Leader is **never** switched automatically to preserve conversational and project context.

6. **Task Relaunch ("Relaunch" Action):**
   - On the live coordinator dashboard, any task row whose status is `failed` or `blocked`, or whose worker terminal is no longer open (e.g. terminal exited, closed, or died due to OS errors such as macOS EPERM on external volumes), displays a **Relaunch** action button.
   - Clicking **Relaunch**:
     - Opens a fresh worker terminal for the same task with the same harness (or its current failover harness), model, and reasoning effort, preserving the task's original `workerPlacement` (opening as a tab in the run's space if alive, else the task's previous space if alive, else a new space).
     - Operates in the same worktree and branch if they still exist, wherever that worktree is. If the worktree was removed, it is recreated under `.stampede-worktrees/<repo>/` on the repository's volume, from the task branch or, if that branch is gone, from the task's base.
     - Supplies the original task request plus a resumption instruction: `"This is a relaunch of task <id>; check git status and the branch log before starting."`
     - Updates the task row in the dashboard (assigns the new terminal, increments `relaunchCount`, and records `relaunchedAt`).
     - A task whose terminal still exists and is actively working cannot be relaunched. Standard folder-trust rules apply.

7. **Detailed Worker Wait Status & Persistent Marker Issues:**
   - **Worker hold explanation:** When dispatch or polling is held by running workers, the dashboard header indicates which task is running and since when: `"waiting: <task> working since HH:MM"` (or `"waiting: <task> +N working since HH:MM"` if several workers are running). A task whose terminal no longer exists or whose agent status is not "working" never counts as running, preventing phantom worker holds.
   - **Concurrent hold reasons:** If a plan with `"concurrent": true` is held, the header states why: `"waiting: write scope overlaps <task>"` or `"waiting: concurrent needs worktrees"`.
   - **Persistent marker issues:** When a marker is unreadable, points to a changed plan file, has an invalid repo or base branch, or is dropped for any other reason, Stampede records the issue in `run.markerIssue`. An unreadable or dropped marker issue **stays visible** on the dashboard even when the marker line scrolls off the visible terminal screen during subsequent reads, remaining until a new marker is posted or a dispatch succeeds. Notifications continue to fire once per issue key.

8. **Coordinator-Owned Worker Completion Handoff to Leader:**
   - **Round outcome evaluation (`workerRoundOutcome`):** The coordinator monitors all workers in a dispatched round and evaluates completion only when every worker in the round has reached a terminal state. If the worker list is empty, or if any worker is still `working`, `blocked`, `unknown`, or `idle` without a settled turn (`settledTurn=true`), the round outcome is `null` and no handoff is sent. Once all workers settle, the coordinator partitions them in input order into `{ finished, stopped }`:
     - **`finished`:** Workers with status `done`, or `idle` with `settledTurn=true`.
     - **`stopped`:** Workers with status `gone` or `launch-error` (these are reported as stopped and are never treated as successful).
   - **Retry & duplicate-prevention expectations:**
     - **Whichever finishes first:** The dashboard keeps watching the workers and the Leader. It queues one summary when the workers settle and sends it when Herdr Core reports the Leader is `idle`. If Herdr Core reports `done` instead, Stampede shows the queued summary on the dashboard and posts one desktop notification. The summary remains queued until the Leader is `idle`.
     - **During task relaunch:** Relaunching a stopped, failed, or blocked worker resets its completion state for the round. While the relaunched worker is starting or working, the round is active again (`null` outcome); once all workers settle after the relaunch, the coordinator sends an updated completion handoff for the new outcome without treating the earlier pre-relaunch state as final.
     - **On dashboard reopen:** Completion handoff state is persisted on the shared run record rather than purely in transient view memory. Closing and reopening or reloading the live coordinator dashboard (via **`Cmd+Shift+S`** → **Show dashboard**) preserves the recorded handoff state and never re-sends a duplicate completion message for a round outcome that was already delivered.
     - **On a failed or ambiguous send:** If `hc send` refuses before typing anything, the coordinator retries after 15 s, then 30 s, then 60 s, up to four attempts in all. After that the dashboard shows the summary as not delivered, posts a desktop notification, and offers **Retry**. If the send times out or its result is unclear, the text may already have been typed, so the coordinator never resends it automatically. The dashboard shows that the summary may not have reached the Leader and offers **Send again**.
   - **Git ground-truth verification still required:** A worker reaching `finished` (`done` or settled `idle`) only signals that its terminal turn ended—it does **not** guarantee valid commits. The Leader (and Stampede integration) must still verify Git ground truth (branch commits ahead of base, clean working tree, `write_scope` compliance, and tests) before merging or declaring a task verified.
   - **Manual acceptance check:** Dispatch a two-worker round in Herdr.app and wait for both workers to finish their tasks. With a Leader that reports `idle` to Herdr Core, verify that after the second worker finishes, the coordinator automatically notifies the Leader and the Leader reports the round's results (including Git verification of both branches) **without any user prompting**.

### Limitations & Operational Constraints

- **Visible screen text detection:** Usage-limit detection inspects the last ~25 non-empty lines of visible terminal text using `hc read`. Sentence patterns match provider-specific error phrases (e.g. `usage limit reached`, `quota exceeded`, `RESOURCE_EXHAUSTED`). Code snippets, comments, diff gutters (`+`, `-`, `|`), and prose discussing rate limits are rejected to avoid false positives, but atypical or updated CLI phrasing might not trigger detection.
- **Best-effort reset times:** Reset timestamps ("resets 3pm", "resets at 15:00", "try again in 2h 13m") are parsed into local time timestamps. If the reset time cannot be parsed or is omitted, Stampede falls back to a default 60-minute cooldown window.
- **Conversation context loss:** Switching to a fallback harness launches a new agent session. The previous agent's in-memory conversational history is lost, but all files, git commits, and uncommitted edits in the worktree remain intact.
- **No automatic Leader switching:** Because the Leader holds the top-level plan DAG, user interaction history, and project coordination context, Stampede never replaces the Leader harness automatically. If the Leader is exhausted, wait for quota reset or start a fresh Leader session with another harness.

---

## Features

- **Native Herdr.app GPUI Dialog ([`herdr-app/mods/stampede/main.js`](herdr-app/mods/stampede/main.js)):** Visual harness discovery via `knownAgents()`, 1-click sign-in tabs, persistent Leader/Worker selection, automatic `STAMPEDE_PLAN_<token>:` detection via `hc read`, and parallel worktree space creation.
- **Interactive Terminal Console (`start` / `console` / `login`):** Full terminal setup and sign-in flow for `herdr` TUI and CLI sessions ([`src/console.ts`](src/console.ts)).
- **Worktree-Isolated Concurrent Execution (`run`):** Runs parallel worker harnesses in isolated worktrees on dedicated `stampede/<task-id>` branches pinned to the checked-out branch or `--base`. Supports opt-in concurrent plan execution (`"concurrent": true`) across rounds with disjoint write scopes.
- **Task Relaunch & Resumption:** 1-click **Relaunch** action on the coordinator dashboard restarts failed, blocked, or terminated workers in their existing worktree and branch with preserved model, effort, and worker placement settings.
- **Plan File Snapshotting & Integrity:** Hashes plan files upon discovery to ensure post-approval edits require explicit marker re-emission before dispatch.
- **Per-Task Model Selection & Reasoning Effort:** Configurable models and reasoning parameters per task (`claude --model`, `codex -m / -c model_reasoning_effort`, `agy --model`) with UI presets in the setup dialog and plan-level overrides. Codex reasoning effort applies even when `model` is omitted.
- **Active Usage-Limit Detection & Safe Failover:** Non-intrusive terminal reading detects provider quota exhaustion and rate limits, highlights affected workers, alerts with parsed reset times, and coordinates clean same-worktree failover (capped at 2 switches per task).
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

## Troubleshooting

### Workers ask to trust ~ / open in the home folder

- **Cause:** The Leader was started or adopted from a directory that is not a git repository (such as your home folder `~`), or an older Stampede version dispatched worktrees without validating the repository root.
- **Fix:**
  - **Start inside the repository:** Switch your active terminal pane in Herdr to your git repository before opening **Start Stampede** (`Cmd+Shift+S`).
  - **Set `"repo"` in the plan:** If the Leader runs outside the repository, ask the Leader to set `"repo": "/path/to/your/repo"` in the plan JSON or inline marker.
  - Stampede strictly enforces that workers **never launch outside a git repository and never in the user's home folder**. If the Leader folder is not a repository and `"repo"` is omitted, the coordinator dashboard alerts you (`Leader folder <folder> is not a git repository; add "repo" to the plan`); re-emit the plan with `"repo"` to start the workers.

### Task blocked with git worktree error

- **Cause:** `git worktree add` failed for an individual task (for example, if the branch `stampede/<task-id>` already exists or the worktree path is locked).
- **Fix:** Stampede does not fall back to an unmanaged directory or home folder. Instead, it isolates the failure to only that task, displaying the first line of the git error directly on its dashboard row, while continuing to run the other tasks in the plan. Resolve the git conflict (for example, run `git branch -D stampede/<task-id>`) and re-emit or resume the plan.

### Plan marker not picked up

- **Cause:** The coordinator monitors the Leader's terminal output for plan markers (`STAMPEDE_PLAN_<token>:`). A marker may not be picked up immediately if the marker path wrapped across lines in a narrow pane, if the marker scrolled off the visible screen while the Leader continued working, if the coordinator is waiting on an active worker or dispatch lock, or if dashboard polling stalled.
- **Fix:**
  - **Keep the marker on one line and short:** Prefer relative repository paths such as `@.stampede/plan-<planId>.json` (for example, `@.stampede/plan-round-1.json`) or an absolute path. Relative `@path` markers are resolved against the Leader's own folder first, then the run's repository. Long paths can wrap across multiple lines in narrow panes; although Stampede automatically rejoins wrapped paths across continuation lines, keeping the path short is safer.
  - **Print the marker as the last line of the reply:** Have the Leader emit the marker as the final line of its message and stop. While the Leader is working, Herdr only exposes its visible screen. A marker that Stampede sees on any read is remembered ("marker pending") and launches even after it scrolls off; only a marker that scrolled off before any read was taken is picked up when the Leader goes idle.
  - **Check the dashboard header labels:** The coordinator header displays real-time read and dispatch states after "last read":
    - `"screen only, Leader working"`: Herdr is reading only the visible screen because the Leader is actively running. Stampede will dispatch pending markers or read full history once the Leader pauses.
    - `"waiting: <reason>"`: Polling is temporarily deferred. Explanations include:
      - `"waiting: <task> working since HH:MM"` (or `<task> +N working since HH:MM`): Held by active workers from a previous round.
      - `"waiting: write scope overlaps <task>"`: A plan with `"concurrent": true` is waiting because its task write scope overlaps a still-running task.
      - `"waiting: concurrent needs worktrees"`: A plan with `"concurrent": true` requires `"worktrees"` isolation.
      - `"waiting: dispatching"`: A dispatch operation is currently in progress.
      - `"waiting: no leader terminal"`: The Leader pane is unavailable.
    - `"marker pending"`: A valid plan marker was detected on screen and is queued for dispatch.
    - `"marker launched (<planId>)"`: The detected marker has already been dispatched for plan `<planId>`. Stampede tracks dispatched marker identities in the run state, recognizing already-launched markers immediately without re-reading or re-parsing the plan file and avoiding unreadable-file warnings.
  - **If nothing happens:** Verify that the header's "last read" timestamp is moving. If polling has stalled or the dashboard pane was closed, press **`Cmd+Shift+S`** in the space and click **Show dashboard** in the setup dialog to reopen or focus and reload the live dashboard pane (pressing `Cmd+Shift+S` alone opens the setup dialog; clicking **Show dashboard** restores the live run's dashboard).

### Plan file changed after marker was posted

- **Cause:** Stampede captures a content hash of the plan file when the marker is first seen. If the file is modified on disk before dispatch occurs, dispatch is blocked to prevent running unreviewed or inconsistent edits.
- **Fix:** Have the Leader emit the plan marker again (e.g. `STAMPEDE_PLAN_<token>: @.stampede/plan-<planId>.json`). Stampede records the new content hash and dispatches the updated plan.

### Worker terminal exited or died (macOS EPERM / crash)

- **Cause:** A worker terminal crashed, closed, or terminated unexpectedly (for example, due to OS file permission errors like macOS EPERM on external volumes or terminal exit).
- **Fix:** On the coordinator dashboard, locate the affected task row and click **Relaunch**. Stampede opens a fresh worker terminal with the same harness, model, effort, and worker placement in the existing worktree and branch, instructing the new worker to check git status and the branch log before resuming work.

### "Plan marker found but unreadable" or dropped marker issue stays visible

- **Cause:** A relative marker path could not be resolved, the referenced plan file was deleted or unreadable, the base branch was invalid, or the plan file was modified after posting.
- **Behavior:** Unreadable and dropped marker issues **stay visible** on the coordinator dashboard even after the marker line scrolls off the Leader terminal screen, ensuring drops are never silent. The issue remains until a new marker is posted or a dispatch succeeds.
- **Fix:** Check the issue reason on the dashboard. Verify that the file path and local base branch exist. Have the Leader emit a new marker with a valid path (or write to `@.stampede/plan-<planId>.json` inside the repository). Emitting a new marker replaces the previous issue and triggers dispatch.

### Leader says Herdr access requires `HERDR_ENV=1`

- **Cause:** The Leader loaded an agent skill written for the older herdr terminal multiplexer. That skill checks for `HERDR_ENV=1` before it uses the `hc` command. Herdr.app does not set `HERDR_ENV`; it sets `HC_TERMINAL_ID` in its terminals instead. The check fails, so the Leader concludes it has no Herdr access, although `hc` works in the pane.
- **Fix:**
  - **Current runs:** Stampede's Leader prompts now tell the Leader that `hc` works in Herdr.app terminals and to ignore `HERDR_ENV` checks, so no action is needed.
  - **Older runs:** Tell the Leader directly that `hc` works in this Herdr.app terminal and that it should ignore the `HERDR_ENV` check.
  - **Optional:** Edit the skill's check so that it also accepts `HC_TERMINAL_ID` (for example, treat Herdr as available when either `HERDR_ENV=1` or `HC_TERMINAL_ID` is set). The skill usually lives under `~/.agents/skills/` or `~/.claude/skills/` (or your harness's equivalent folder).
  - **Sandboxed harnesses:** If the harness runs commands in a sandbox or asks for permission, approve the `hc` command (or add it to the harness's allowlist) so the Leader can run it.

---

## Documentation

- [`herdr-app/RECIPE.md`](herdr-app/RECIPE.md) — Herdr.app mod specification (`herdr.dev/mods` format).
- [`docs/model-selection-and-failover.md`](docs/model-selection-and-failover.md) — Comprehensive guide to model selection, reasoning effort flags, limit detection, and worktree failover.
- [`docs/resources.md`](docs/resources.md) — Resources and host-wide locks: the plan `resources` field, task `needs`, integer ranges, `{{resource:NAME}}` placeholders, `stampede-lease`, lock folder and the cross-run notice.
- [`docs/herdr-api-mapping.md`](docs/herdr-api-mapping.md) — Verified Herdr CLI schemas, error codes, and operational behavior.
- [`docs/provider-compatibility.md`](docs/provider-compatibility.md) — Herdr harness compatibility matrix (including harness aliases such as `antigravity` → `agy`), rate-limit handling, and folder-trust behavior.
- [`skills/swarm-leader/SKILL.md`](skills/swarm-leader/SKILL.md) — Leader harness skill for conversational planning and orchestration.
- [`templates/AGENTS.swarm.md`](templates/AGENTS.swarm.md) — Delimited project policy template for `AGENTS.md`.

---

## License

This project is licensed under the [MIT License](LICENSE).
