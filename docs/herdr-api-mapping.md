# Herdr API Mapping — Phase 0 Findings

**Status:** Investigation in progress (Phase 0 spike)
**Installed Herdr:** `0.9.3` (`~/.local/bin/herdr`), socket API **protocol 22**, schema_version 1
**Repo:** `herdrdev/herdr` — public, Apache-2.0 (confirmed)
**Authoritative source:** the installed CLI + `herdr api schema --json`. Docs (`herdr.dev/docs`) are secondary.

Raw captures live in `docs/phase0/`:
- `herdr-api-schema.json` — full socket API schema (272 KB, protocol 22)
- `herdr-snapshot-example.json` — live `herdr api snapshot`
- Research artifacts summarized below.

---

## 1. Headline conclusions

1. **Herdr has a first-class plugin system** (`herdr plugin ...` CLI + `plugin.*` socket methods). The plan's "plugin" assumption is **valid**, not speculative. There is no separate SDK — a plugin is a directory with a `herdr-plugin.toml` manifest and argv commands that call back into the `herdr` CLI/socket. "The entire Herdr CLI is the plugin API."
2. **All primitives the plan depends on exist and are verified live:** worktrees, agent spawn/prompt/wait/read/stop, event subscription, session snapshot, workspaces/tabs/panes.
3. **Prior art already exists on this machine:** the `community.harness-relay` plugin ("Harness Relay", `~/GitHub/relay`, by `dsmailes`) implements a *sequential baton-passing* multi-harness workflow. Herdr Swarm's differentiation must be **parallelism + worktree isolation + durable coordinator + integration queue**. See §6 — this is a strategic decision for the user.
4. **No sandbox / no permissions model.** Plugins run as the user with full CLI access. Security is the plugin author's responsibility (matches plan §11).

---

## 2. Plugin package model (verified)

A plugin = a directory containing `herdr-plugin.toml` (only that filename is recognized) + executables.

### Manifest schema (from v0.9.3 source `src/app/api/plugins/manifest.rs` + 3 live installed plugins)

| Table | Required fields | Notes |
|---|---|---|
| top level | `id`, `name`, `version`, `min_herdr_version` | `description`, `platforms` optional (missing `platforms` = warning). `id` ≤120 chars. |
| `[[build]]` | `command` | per-item `platforms`; runs **only on `plugin install`**, not `plugin link`. |
| `[[startup]]` | `command` | one-shot per server start; env `HERDR_PLUGIN_EVENT=startup`. |
| `[[actions]]` | `id`, `title`, `command` | optional `contexts` (`global\|workspace\|tab\|pane\|selection`), `description`, `platforms`. |
| `[[events]]` | `on`, `command` | `on` e.g. `worktree.created`, `pane.agent_status_changed`. Unknown names = warning. |
| `[[panes]]` | `id`, `title`, `command` | `placement` (`overlay` default, `popup`, `split`, `tab`, `zoomed`), `width`/`height` for popup. |
| `[[link_handlers]]` | `id`, `title`, `pattern` (Rust regex), `action` | Ctrl/modified-click URL handler; `action` must exist in same plugin. |

- `command` is an **argv array** (no shell). Local (action/pane) ids may not contain dots.
- Keybindings are user-config only (`[[keys.command]]` with `type="plugin_action"`), not registerable by the plugin.

### Runtime / environment injected into every plugin command
`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HERDR_BIN_PATH`, `HERDR_PLUGIN_ID`, `HERDR_PLUGIN_ROOT`, `HERDR_PLUGIN_CONFIG_DIR`, `HERDR_PLUGIN_STATE_DIR`, `HERDR_PLUGIN_CONTEXT_JSON`; plus `HERDR_PLUGIN_ACTION_ID` (actions), `HERDR_PLUGIN_EVENT`/`_JSON` (events), `HERDR_PLUGIN_ENTRYPOINT_ID` (panes), and optional `HERDR_WORKSPACE_ID`/`TAB_ID`/`PANE_ID`. cwd = plugin dir.

- **Durable state → `HERDR_PLUGIN_STATE_DIR`**, user config/.env → `HERDR_PLUGIN_CONFIG_DIR`. **Do not** store state in `HERDR_PLUGIN_ROOT` (GitHub installs are managed checkouts). No Herdr-managed storage API in v1 → the plan's SQLite DB should live under `HERDR_PLUGIN_STATE_DIR` (answers plan §16 Q3).

### Install / develop
- Local dev: `herdr plugin link <absolute-path> [--disabled]` (no build step runs).
- Distribution: `herdr plugin install <owner>/<repo>[/subdir] [--ref REF]` (GitHub shorthand only; runs `[[build]]` after confirmation).
- `herdr plugin list [--json]`, `config-dir <id>`, `log list`, `enable/disable/unlink`, `action <list|invoke>`, `pane <open|focus|close>`.
- ⚠️ `herdr plugin update` was added in **v0.9.4** — do not rely on it for a 0.9.3 floor.

---

## 3. CLI command groups (verified present)

`api` (`snapshot`, `schema`), `plugin`, `integration`, `worktree`, `agent`, `pane`, `workspace`, `tab`, `session`, `notification`, `machine`, `config`, `channel`, `server`, `status`, `completion`.

`herdr integration install <kind>` wires up agent CLIs. Supported agent **kinds**: `pi, claude, codex, gemini, cursor, devin, agy, cline, omp, mastracode, opencode, copilot, kimi, kiro, droid, amp, grok, hermes, kilo, qodercli, qwen, letta, maki, muse`.

---

## 4. Socket API methods relevant to the coordinator (verified in schema)

- **Agents:** `agent.start` (name + `--kind` + `--pane`), `agent.prompt` (`--wait`, `--until`, `--timeout`), `agent.wait`, `agent.read`, `agent.get`, `agent.list`, `agent.send_keys`, `agent.focus`, `agent.rename`, `agent.explain`, `agent.view.set/clear`.
  - Agent states: `idle | working | blocked | done | unknown`. `agent start` returns only when the agent is detected and ready (30s default). `agent prompt --wait` waits for first settled `idle|done|blocked` and requires observed `working`/`blocked` activity (else `agent_prompt_stalled`).
- **Worktrees:** `worktree.create` (`--branch`, `--base`, `--path`, `--label`), `worktree.open`, `worktree.list`, `worktree.remove`. (Live-verified on this repo.)
- **Workspaces/Tabs/Panes:** `workspace.*`, `tab.*`, `pane.split/run/read/wait_for_output/report_agent/...`.
- **Events:** `events.subscribe`, `events.wait`. Event types include `worktree_created/opened/removed`, `pane_agent_status_changed`, `pane_created/closed/exited`, `workspace_*`, `tab_*`, `layout_updated`.
- **State:** `session.snapshot` / `api snapshot` (live-verified) — supports restart reconciliation (plan §6, Phase 4).
- **Plugin surface:** `plugin.action.invoke` carries a rich `PluginInvocationContext` (focused pane id/cwd/agent/status, tab, workspace, selected text, correlation_id).

---

## 5. Phase 0 spike checklist status

| Item | Status |
|---|---|
| Plugin discovery/install/manifest/lifecycle | ✅ Verified (manifest schema + 3 live plugins) |
| How plugins invoke CLI/socket | ✅ `HERDR_BIN_PATH` + `HERDR_SOCKET_PATH`; CLI is the API |
| Agent spawn/prompt/read/cancel/status | ✅ Verified in schema + skill |
| Atomic "wait for completion" + meaning of done | ✅ `agent prompt --wait`; `done` vs `idle` are both "ready for input" (seen-state distinction) |
| Event stream + restart state enumeration | ✅ `events.subscribe`/`wait` + `session.snapshot` |
| Worktree create/list/remove + branches | ✅ Live-verified |
| Launch agent in specific worktree w/ chosen harness | ✅ worktree→workspace, `agent start --kind --pane` |
| Plugin state/log location + background processes | ✅ `HERDR_PLUGIN_STATE_DIR`; `[[startup]]` long-running processes |
| Skills visible in spawned sessions | ◻ Reasoned (native harness discovery is unaffected by Herdr launch); not exhaustively tested |
| Min version / platform | ✅ `min_herdr_version` gate; platforms linux/macos/windows |

**Remaining Phase 0 work:** provider auth/automation terms for Claude Code & Codex unattended use (plan §10/§16 Q7).

### Empirical spike result (PASSED)

Full happy path executed live via the `herdr` CLI on a disposable `/tmp` fixture repo, then cleaned up (state restored):

1. `worktree create --cwd <fixture> --branch spike/worker-a --no-focus` → workspace `wD`, root pane `wD:p1`, checkout at `~/.herdr/worktrees/repo/spike-worker-a`. **Herdr owns the worktree checkout path** (under `~/.herdr/worktrees/<repo>/<label>`), not the plugin.
2. `agent start spikeworker --kind codex --pane wD:p1` → returned `agent_not_ready` because Codex showed a **"Trust this folder?" startup dialog**; the agent name stayed usable. Answered via `agent send-keys spikeworker enter`.
3. `agent prompt spikeworker "...create SPIKE_OK.txt..." --wait --timeout 180000` → settled to `agent_status: done`.
4. **Ground truth verified** (not self-report): `SPIKE_OK.txt` = `hello-stampede`, present only in the isolated worktree, untracked on `spike/worker-a`.
5. Cleanup: `worktree remove --workspace wD --force` (stops worker + removes worktree), then `workspace close <source-repo-ws>`, then delete fixture. Verified agent list and workspace list returned to pre-spike state.

### Operational findings that shape the coordinator design

- **Stampede needs no tlh/pi anywhere.** The coordinator is the *plugin* (plain code Herdr launches), and lead/workers are vanilla harnesses launched via `herdr agent start --kind`. Verified by launching the **stock** `codex`, `claude`, and `agy` CLIs — the first-run trust dialogs each threw are the vendor CLIs' own prompts, proving no wrapper. Installed & signed in here: `claude`, `codex`, `agy` (Antigravity, `~/.local/bin/agy`); not installed: `gemini`, `cursor`, `opencode`.
- **Parallel + isolation verified (twice).** `claude`+`agy` and the intended default `codex`+`claude` pairing each ran concurrently in separate worktrees; both settled `done`; each produced only its own file; neither leaked into the other's tree (early evidence for plan Phase 2).
- **Harnesses can self-update and exit on launch.** On one run, `codex` detected an update, ran `npm install -g @openai/codex`, printed "Please restart Codex", and dropped back to the shell; the agent was gone (`agent get` returned no status, pane at prompt). The coordinator must treat "spawned but exited / asks to restart" as a distinct state and relaunch (a relaunch succeeded immediately, with trust already remembered so no second dialog). Reinforces: never infer progress from spawn success; confirm via live agent/pane state + filesystem.
- **Agent-start name reuse / timeout gotcha.** Reusing a just-exited agent name and chaining reads can hang; using a fresh name and reading the `agent_started` result directly was reliable.
- **Folder trust is remembered per repo path** by the harness (Codex relaunch skipped its dialog), so the coordinator pays the trust-approval cost roughly once per repo per harness, not per task.
- **Startup approval dialogs are real AND differ per harness.** A freshly spawned harness in a new worktree blocks on a folder-trust prompt before any task runs. The dialogs are **not uniform**: Codex defaults to "Trust and continue" (Enter accepts); Antigravity defaults to "Yes, I trust" (Enter accepts); **Claude Code defaults to "No, exit" — Enter would QUIT** (trust is the second option; needs Down then Enter). The coordinator must **parse each dialog**, not blind-send Enter, and route trust through policy/human approval. Both a friction point and a §11 safety control.
- **Agent status reliability depends on up-to-date integration hooks.** The installed `claude` (v10<v11) and `codex` (v8<v10) agent-state hooks are outdated; `agent get` intermittently returned no status, though `agent prompt --wait` still settled to `done`. Stampede should check `herdr integration status` and warn when hooks are stale, and always treat the git/filesystem diff as the authority over reported status (matches plan §5 "never trust self-reported completion").
- **`worktree remove` is the clean teardown primitive** — it stops the hosted worker and removes the linked worktree in one call. The source-repo workspace is opened separately and must be closed on its own.
- **No `agent stop` verb** — stop a worker by closing its pane/workspace or removing its worktree.

### Corrections & findings from live coordinator integration (sta-tooj)

- **CORRECTION — `agent get` status field.** On Herdr 0.9.3 the authoritative path for a started agent's status is **nested `result.agent.agent_status`**; the top-level `result.agent_status` is unreliable (often absent), which made every started agent look "gone" and triggered spurious relaunches hitting `agent_pane_busy`. Read nested first, fall back to top-level. (Supersedes the earlier top-level-only note.)
- **Codex update prompt blocks unattended runs.** Separate from the self-update-on-launch case, Codex can show an interactive "Update available — Update now / Skip / Skip until next version" dialog. The trust parser correctly does NOT treat it as trust; the task fails safe as `not_ready`. Net: **Codex is currently fragile for unattended use** whenever it wants to update — the live e2e was switched to `claude`. Provider-compatibility implication for plan §10.
- **Harness saves folder-trust in its OWN user config, keyed by the real (resolved) path.** Auto-approving a trust dialog wrote entries for `/private/tmp/<fixture>` into `~/.codex/config.toml` and `~/.claude.json`. These persist after the fixture is deleted (harmless cruft). Stampede's auto-approve path mutates user config as a side effect — worth surfacing to users.
- **`--trust-repository` is Herdr's own per-request Git trust, NOT the harness folder-trust dialog.** Using it does not suppress the Codex/Claude trust prompts; they still appear.
- **Post-accept dialog race.** After sending trust-accept keys the dialog can linger briefly on screen; only treat it as unresolved if it persists through the final poll.

---

## 6. Strategic finding — Relay prior art (decision needed)

`community.harness-relay` (`~/GitHub/relay`, Node ESM, Apache-ish, installable via `herdr plugin install dsmailes/relay`) already does multi-harness coordination:

| Aspect | Harness Relay (exists) | Herdr Swarm (plan.md) |
|---|---|---|
| Model | Sequential **baton** — one active harness at a time | **Parallel** workers on independent tasks |
| Isolation | Single working tree; closes previous harness tab | One **git worktree/branch per worker** |
| State | `store.mjs` (plugin state dir) | Durable SQLite coordinator + leases + DAG |
| Integration | Commits the final result | **Serial integration queue** w/ scope + validation gates |
| Review | Next harness reviews previous step | Independent reviewer, read-only where feasible |

**Implication:** Herdr Swarm is genuinely differentiated (parallelism, isolation, integration), but Relay is an excellent reference for harness detection, the `herdr` CLI wrapper, store, steps, and console/timeline panes. Options for the user:
- **A.** Build Herdr Swarm fresh, borrowing Relay's patterns as reference.
- **B.** Fork/extend Relay toward parallel+worktree mode.
- **C.** Reposition Swarm as explicitly "parallel mode" complementary to Relay's "sequential mode".

Recommend deciding this before any coordinator code.
