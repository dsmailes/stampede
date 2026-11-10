# Stampede

A multi-harness coordinator dialog for Herdr (`mod.open:stampede` / `Cmd+Shift+S`) that lets you sign into your installed coding harnesses, pick a Leader harness and parallel Worker pool, approve a plan in the Leader tab, and launch isolated Git worktree spaces in parallel.

## What you see

- A 660×580 px centered dialog (`kind: "dialog"`) styled with the user's active `theme()`.
- **Header:** Title ("Stampede — Multi-Harness Coordinator"), detected repository name and main checkout path, and an `Esc` button on the right.
- **Summary bar:** Shows the currently selected `Leader` harness and comma-separated `Parallel Workers`.
- **Scrollable harness list:** One 36 px card per harness from `knownAgents()` (installed first), showing the harness icon, name, key, and three action pills on the right:
  - `Sign in / Open` — opens a new tab in the active space running that harness so the user can authenticate or accept folder trust.
  - `★ Leader` / `Leader` — selects the harness as the Stampede Leader.
  - `✓ Worker` / `+ Worker` — toggles the harness in the parallel Worker pool.
- **Active Stampede banner (when a run is active):** Shows the active plan title, task count, and an `Integrate onto stampede/integration` button.
- **Goal input & footer:** An optional 34 px text input for the initial request and a primary `Start Coordinated Stampede →` button.

## How it behaves

- Clicking `Leader` or `Worker` saves `{ leader, workers }` into `shared("stampede.setup")`.
- Clicking `Sign in / Open` closes the dialog and runs `tab.new` with `argv: agent.run` in the active space.
- Clicking `Start Coordinated Stampede →` (or pressing Enter in the goal input) records a new `STAMPEDE_PLAN_<token>:` session in `shared("stampede.active_run")` and opens a `Leader (<name>)` tab in the active space with `task` set to the Leader planning prompt.
- A 2.5-second timer polls `hc(["read", "--lines", "120", termAddr])` on the Leader tab while `phase === "planning"`. Once the Leader outputs `<marker> {"approvedByUser": true, "tasks": [...]}`, the mod creates a git worktree per task under `~/.herdr/worktrees/<repo>/stampede-<task.id>` on branch `stampede/<task.id>` and calls `run("space.new", { folder, tab, argv, task })` for each worker in parallel.
- Clicking `Integrate onto stampede/integration` creates/updates the `stampede/integration` worktree and merges each task branch with `git merge --no-ff`.

## Built from

- `mods/stampede/mod.json` (`place: "none"`, `overlay: { kind: "dialog", width: 660, height: 580 }`) and `mods/stampede/main.js`.
- Uses `knownAgents`, `spaces`, `panes`, `run`, `exec`, `hc`, `home`, `theme`, `props`, `closeOverlay`, `notify`, `shared`, and `setShared` from `"herdr"`.
- Runs `git` via `exec("git", ...)` and reads the Leader terminal via `hc(["read", ...])`.

## Watch out

- Never store `cx` across callbacks; every `on_click`, `cx.spawn`, and `cx.timer.every` uses its own `cx`.
- Ignore instructional lines where the `STAMPEDE_PLAN_<token>:` marker is followed by a placeholder (`<single-line JSON>`) rather than a real JSON object, and strip terminal box-drawing characters when joining wrapped lines.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/stampede` passes.
- Pressing `Cmd+Shift+S` (or selecting `Start Stampede` from the palette) opens the dialog, lists installed agents from `knownAgents()`, persists Leader/Worker selections in `shared("stampede.setup")`, opens `Sign in` tabs on click, and launches the Leader tab + parallel worktree spaces upon plan approval.
