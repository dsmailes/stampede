# Provider Compatibility & Operational Constraints

This document summarizes verified compatibility, authentication, and unattended execution behavior for harnesses coordinated by **Stampede** (`community.stampede`) on Herdr `>= 0.9.3`.

## Supported Harnesses (All Herdr Agent Kinds)

Stampede is **harness-agnostic**: `TaskContract.preferred_harness`, the scheduler, and `HerdrAdapter.startAgent` accept **any `--kind` supported by Herdr** (`herdr integration install <kind>`):

`claude`, `codex`, `agy`, `gemini`, `cursor`, `opencode`, `copilot`, `cline`, `amp`, `droid`, `kiro`, `devin`, `kimi`, `qwen`, `grok`, `hermes`, `kilo`, `qodercli`, `letta`, `maki`, `muse`, `omp`, `mastracode`, `pi`.

**Aliases:** `antigravity` is accepted as an alias for `agy` everywhere a harness name is read (console Leader/Worker prompts, `--harness`, and a Leader plan's `preferred_harness` / `harness`). Harness names are trimmed and lowercased; unknown or custom kinds pass through unchanged. See `HARNESS_ALIASES` / `normalizeHarnessKind` in [`src/adapters/harnesses.ts`](../src/adapters/harnesses.ts).

| Harness | Kind ID | Role Support | Subscription Auth | Startup Trust Dialog | Live Validation Status | Notes |
|---|---|---|---|---|---|---|
| **Claude Code** | `claude` | Leader / Worker | Existing CLI login (`claude`) | Numbered menu with a `❯` cursor | Live-verified (Phase 0/1) | High unattended stability; recommended default when installed. |
| **Codex CLI** | `codex` | Leader / Worker | Existing CLI login (`codex`) | Numbered menu with a `›` cursor (`1. Trust and continue` / `2. Quit`), trust applied at the repo root | Live-verified (Phase 0) | Can self-update on launch (`Please restart`) or show an update dialog; `HerdrAdapter.startAgent` handles fresh-name relaunch on restart prompts and fails safe (`not_ready`) on unparsed dialogs. |
| **Antigravity CLI** | `agy` | Leader / Worker | Existing CLI login (`agy`) | Unnumbered menu with a plain `>` cursor (`Yes, I trust this folder` / `No, exit`) | Live-verified (Phase 0) | Tested concurrently alongside `claude` in isolated worktrees. `antigravity` is accepted as an alias for `agy`. |
| **Other Herdr Harnesses** | `gemini`, `cursor`, `opencode`, `copilot`, `cline`, `amp`, `droid`, `kiro`, `devin`, etc. | Leader / Worker | Existing CLI login per harness | Parsed via `parseTrustDialog` (deny by default) | Supported via generic adapter | Probed automatically by `init` and `detectHarness()` when installed on `PATH` and wired via `herdr integration install <kind>`. |

## Authentication & Subscription Policy

1. **No credential scraping or token sharing:** Stampede invokes official harness CLIs inside Herdr panes using the developer's existing interactive CLI authentication. Stampede never reads, copies, or logs provider API keys or session tokens.
2. **Rate-limit & quota respect:**
   - Stampede never fabricates exact subscription usage percentages; capacity is reported qualitatively (`available`, `throttled`, `exhausted`, `unknown`).
   - When a worker outputs a provider rate-limit or usage-limit message (e.g., `429`, `usage limit`, `quota exceeded`, `try again in X minutes`), [`detectRateLimitSignal`](../src/adapters/harnesses.ts) extracts the cooldown duration (or applies exponential backoff) and persists it in SQLite (`harness_state`).
   - In the Herdr mod, [`detectUsageLimit`](../herdr-app/mods/stampede/lib/limits.js) inspects the visible screen text of worker panes (last ~25 non-empty lines) using native CLI error phrases and extracts reset timestamps.
   - Ready tasks automatically wait or failover to another permitted Herdr harness without violating provider limits.

## Model Selection & Reasoning Effort Flags

Stampede maps abstract `model` and `effort` task fields to native CLI flags:

| Harness | Normalized Kind | Model Flags | Reasoning Effort Flags | Notes |
|---|---|---|---|---|
| **Claude Code** | `claude` | `--model <model>` | N/A | Accepts aliases (`opus`, `sonnet`, `haiku`) or full model identifiers. |
| **Codex CLI** | `codex` | `-m <model>` | `-c model_reasoning_effort=<effort>` | `effort` must be `low`, `medium`, or `high`; applies with or without an explicit `model`. |
| **Antigravity CLI** | `agy` | `--model <model>` | N/A | `--model` is inserted before `-i` (`--prompt-interactive`). |
| **Other Harnesses** | Any other kind | None | None | Logs warning; executes with default harness configuration. |

**Model Isolation Rule:** When a task fails over to an alternative harness on usage limits, the fallback harness **never inherits the original model**. Models and reasoning effort flags are stripped (`model: undefined`, `effort: undefined`), allowing the replacement harness to run cleanly on its own default settings.

See [`docs/model-selection-and-failover.md`](model-selection-and-failover.md) for full architectural and operational documentation.

## Folder-Trust Dialogs & User Config Mutation

- **Default policy (`requireApprovalPolicy`):** Denies automatic keypresses into folder-trust dialogs and marks the task `needs_human` so a human can inspect and approve the worktree.
- **Opt-in (`--auto-approve-trust` / `STAMPEDE_AUTO_APPROVE_TRUST=1`):** Intended **only** for controlled fixture validation. Note that accepting a folder-trust dialog causes the underlying harness CLI to record the worktree path in its own user config (e.g., `~/.claude.json` or `~/.codex/config.toml`).
- **No workers in home or outside git repos (Herdr mod):** The Herdr mod (`herdr-app/mods/stampede`) enforces that workers never launch outside a git repository and never in the user's home folder (`~`), preventing spurious folder-trust dialogs for `~` across all workers (the CLI in `src/` does not enforce this). If the Leader runs outside a git repository, the mod will not start workers until the plan sets a valid `"repo"` path; auto-trust never auto-trusts `~`.
- **Trust-prompt notes:**
  - **Codex:** Numbered menu with a `›` cursor (`1. Trust and continue` / `2. Quit`), trust applied at the repo root.
  - **Antigravity:** Unnumbered menu with a plain `>` cursor (`Yes, I trust this folder` / `No, exit`).
  - **Claude Code:** Numbered menu with a `❯` cursor.

## Herdr Integration Hooks

- Stampede checks `herdr integration status` before launching workers and logs a warning if a harness hook is outdated (e.g., `claude` or `codex` hook version mismatch).
- Because terminal status hooks can degrade when stale, **git ground-truth** (verified commit SHA on the expected `stampede/<id>` branch, new since pinned `--base`, clean working tree, and all changed files within `write_scope`) is always the sole authority for task verification and integration.
