# Provider Compatibility & Operational Constraints

This document summarizes verified compatibility, authentication, and unattended execution behavior for harnesses coordinated by **Stampede** (`community.stampede`) on Herdr `>= 0.9.3`.

## Compatibility Matrix

| Harness | Kind ID | Role Support | Subscription Auth | Startup Trust Dialog | Unattended Stability | Notes |
|---|---|---|---|---|---|---|
| **Claude Code** | `claude` | Leader / Worker | Existing CLI login (`claude`) | Numbered or unnumbered (`❯ No, exit` / `Yes, I trust this folder`) | High | Recommended default for both leader and unattended worker execution. |
| **Codex CLI** | `codex` | Leader / Worker | Existing CLI login (`codex`) | Numbered menu (`1. Yes, proceed`) | Moderate | Can self-update on launch (`Please restart`) or show an update dialog; `HerdrAdapter.startAgent` handles fresh-name relaunch on restart prompts and fails safe (`not_ready`) on unparsed dialogs. |
| **Antigravity CLI** | `agy` | Worker | Existing CLI login (`agy`) | Numbered menu | Moderate | Supported as an optional fallback harness when installed on `PATH`. |

## Authentication & Subscription Policy

1. **No credential scraping or token sharing:** Stampede invokes official harness CLIs inside Herdr panes using the developer's existing interactive CLI authentication. Stampede never reads, copies, or logs provider API keys or session tokens.
2. **Rate-limit & quota respect:**
   - Stampede never fabricates exact subscription usage percentages; capacity is reported qualitatively (`available`, `throttled`, `exhausted`, `unknown`).
   - When a worker outputs a provider rate-limit or usage-limit message (e.g., `429`, `usage limit`, `quota exceeded`, `try again in X minutes`), [`detectRateLimitSignal`](../src/adapters/harnesses.ts) extracts the cooldown duration (or applies exponential backoff) and persists it in SQLite (`harness_state`).
   - Ready tasks automatically wait or failover to another permitted harness that satisfies `required_skills` without violating provider limits.

## Folder-Trust Dialogs & User Config Mutation

- **Default policy (`requireApprovalPolicy`):** Denies automatic keypresses into folder-trust dialogs and marks the task `needs_human` so a human can inspect and approve the worktree.
- **Opt-in (`--auto-approve-trust` / `STAMPEDE_AUTO_APPROVE_TRUST=1`):** Intended **only** for controlled fixture validation. Note that accepting a folder-trust dialog causes the underlying harness CLI to record the worktree path in its own user config (`~/.claude.json` or `~/.codex/config.toml`).

## Herdr Integration Hooks

- Stampede checks `herdr integration status` before launching workers and logs a warning if a harness hook is outdated (e.g., `claude` or `codex` hook version mismatch).
- Because terminal status hooks can degrade when stale, **git ground-truth** (verified commit SHA on the expected `stampede/<id>` branch, new since pinned `--base`, clean working tree, and all changed files within `write_scope`) is always the sole authority for task verification and integration.
