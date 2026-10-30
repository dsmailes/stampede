# Stampede — Phase 1 Summary & Follow-ups

Phase 1 delivered the **single-worker vertical slice** of the Stampede Herdr plugin:
one bounded task is planned, run by a vanilla harness in an isolated git worktree,
verified against git ground-truth, and recorded in durable state that survives restart.

Status: **complete.** Built on `feature/phase1-single-worker`. Unit suite 56/56.
Live end-to-end verified (real `claude` worker committed, git-verified) and an
independent deterministic restart/no-duplicate gate passed.

## What was built

| Area | Module | Notes |
|---|---|---|
| Plugin scaffold | `herdr-plugin.toml`, `package.json`, `tsconfig.json`, `src/cli.ts` | id `community.stampede`, min_herdr_version 0.9.3, `plan`/`status` actions, `[[build]]` = `npm ci` + `npm run build`. TypeScript → `dist/` (not committed; built on install or locally for `plugin link`). |
| Herdr adapter | `src/adapters/herdr.ts` | argv-only wrapper: worktree create/remove, agent start/prompt/get/read, snapshot, integrationStatus. Per-harness trust-dialog parsing (deny by default), self-update/restart handling, fresh-name spawning. |
| Git adapter | `src/adapters/git.ts` | ground-truth verification: `changedPathsSince(base)`, `verifyCommit(sha, branch, base)` (new-since-base + ancestry), scope globbing, SHA/ref hardening. |
| Schema + state | `src/storage/contract.ts`, `src/storage/store.ts` | `TaskContract` + validation; `node:sqlite` store in `HERDR_PLUGIN_STATE_DIR`; state machine, atomic lease, `task_events` audit, `PRAGMA user_version` + migration. |
| Coordinator | `src/coordinator.ts` | `plan`/`run`/`status`: build+validate contract → worktree+branch → atomic lease → spawn vanilla harness (trust policy) → prompt → collect report → git-verify → persist every transition. `--dry-run`, `--auto-approve-trust` opt-in. |

Key verified Herdr facts and operational findings are in `docs/herdr-api-mapping.md`.

## Open follow-ups (from final code review — not blocking Phase 1)

Hardening items, mostly Phase 4 / provider-safety scope. Highest value first.

### Should-fix (do before relying on `--auto-approve-trust` unattended)
1. **Post-trust `blocked` counts as started** (`herdr.ts` startAgent / post-accept loop). Any status incl. `blocked` returns `started`; a second dialog after trust (e.g. Claude's `.mcp.json` servers prompt) could receive the prompt's blind Enter. Fix: only `idle|working|done` = started; on `blocked` read pane and return `not_ready`/`trust_required`; `runTask` must confirm `idle` before `prompt`.
2. **Worktree created before lease claimed** (`coordinator.ts`). Herdr side effects precede the atomic claim; the race loser force-removes. Fix: claim lease first, then createWorktree, then attachWorktree; on failure `leased→ready`.
3. **Base not pinned / source repo unchecked** (`coordinator.ts`). Pass `--base <base>` to createWorktree; add `merge-base --is-ancestor base HEAD` to verify; assert `headSha(repo) === base` (worker must not touch the source checkout).
4. **`--id` not sanitized** (`contract.ts` validate). It flows into branch name, worktree label/path, and agent name. Require `^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$`.

### Nice-to-have
- Stop the worker agent on failure/`needs_human` (it can keep running / commit after the task is marked failed) — or record `agent_still_running`.
- `validation_commands` are not executed; "verified" means commit + scope only. Document or run them.
- Tighten unnumbered trust-menu parsing (only accept 2–3 same-indent option lines); add a "dialog lingers after accept" test.
- Wrap state-change + its event row (and the migration) in `BEGIN IMMEDIATE`/`COMMIT`; refuse to open a DB whose `user_version` exceeds the known schema.
- CLI: plugin-invoked `plan` passes no args (needs `STAMPEDE_REQUEST`); `--repo` not checked to be a git repo; a request starting with `--` is dropped; no `failed→ready` retry path (and retry would collide with the existing `stampede/<id>` branch).

### Provider / environment notes
- **Codex is fragile unattended**: it can self-update on launch (exits, "Please restart") and/or show an "Update available" dialog that fails the task safe as `not_ready`. `claude` was used for the live gate. Revisit for plan §10.
- **Stale Herdr integration hooks** (`claude` v10<v11, `codex` v8<v10) degrade status detection; coordinator warns via `integrationStatus()` and always treats git diff as authority.
- **Auto-approving trust mutates the harness's own user config** (writes the resolved repo path into `~/.codex/config.toml` / `~/.claude.json`). Surface this to users.
