# Model Selection, Fallback & Usage-Limit Failover

This document describes model selection, reasoning effort configuration, usage-limit detection, and worktree failover in **Stampede** (`community.stampede`).

---

## 1. Plan Schema & Task Contract Specification

Stampede's Leader–Worker coordination protocol allows each task in a plan to specify an optional target model, reasoning effort, and fallback harness order.

### Field Definitions

| Field | Type | Description | Validation Rules |
|---|---|---|---|
| `model` | `string` (optional) | Model ID or alias for the task's assigned harness (e.g. `sonnet`, `opus`, `haiku`, `gpt-5-codex`, `gpt-5`). | Trimmed; must match `/^[A-Za-z0-9._:\/-]{1,80}$/` (1–80 chars, alphanumeric plus `._:/-`, no whitespace or shell metacharacters). When omitted or empty, the harness default (or run-level default) applies. Invalid values trigger validation errors. |
| `effort` | `string` (optional) | Reasoning effort level for reasoning-capable harnesses (specifically **Codex**). | Must be one of `"low"`, `"medium"`, or `"high"`. Ignored (not an error) for other harnesses. |
| `fallback` / `fallback_harnesses` | `string[]` (optional) | Ordered list of alternative harness names to execute this task if the preferred harness hits a quota or usage limit. | Normalized via harness aliases (`antigravity` → `agy`). Duplicates and the task's own `preferred_harness` are automatically stripped. |

### Complete Plan Marker Examples

#### Single-Line Inline Marker Example

When communicating an approved plan directly in terminal output, the Leader emits the marker and JSON on a **single line**:

```text
STAMPEDE_PLAN_7b82f1c0: {"planId":"round-1","title":"User Authentication & Dashboard","approvedByUser":true,"tasks":[{"id":"auth-api","title":"Auth API endpoints","request":"Implement JWT authentication endpoints in src/auth","write_scope":["src/auth/**"],"depends_on":[],"preferred_harness":"claude","model":"sonnet","fallback":["codex","agy"]},{"id":"metrics-ui","title":"Metrics dashboard UI","request":"Build metrics dashboard and visualization components in src/ui","write_scope":["src/ui/**"],"depends_on":[],"preferred_harness":"codex","model":"gpt-5-codex","effort":"high","fallback":["claude"]}]}
```

> [!NOTE]
> The reserved plan identifier `"EXAMPLE"` is used exclusively in documentation and Leader prompt templates; real plans dispatched by Stampede must use unique identifiers (such as `"round-1"`, `"round-2"`).

#### File Handoff Format Example

Because markdown rendering or terminal line-wrapping can distort large JSON payloads (such as escaping backslashes), larger plans should be written to `.stampede/plan-<planId>.json` in the repository root:

```json
{
  "planId": "round-1",
  "title": "User Authentication & Dashboard",
  "approvedByUser": true,
  "isolation": "worktrees",
  "tasks": [
    {
      "id": "auth-api",
      "title": "Auth API endpoints",
      "request": "Implement JWT authentication endpoints in src/auth",
      "write_scope": ["src/auth/**"],
      "depends_on": [],
      "preferred_harness": "claude",
      "model": "sonnet",
      "fallback": ["codex", "agy"]
    },
    {
      "id": "metrics-ui",
      "title": "Metrics dashboard UI",
      "request": "Build metrics dashboard and visualization components in src/ui",
      "write_scope": ["src/ui/**"],
      "depends_on": [],
      "preferred_harness": "codex",
      "model": "gpt-5-codex",
      "effort": "high",
      "fallback": ["claude"]
    }
  ]
}
```

The Leader tab then outputs the compact reference marker:

```text
STAMPEDE_PLAN_7b82f1c0: @.stampede/plan-round-1.json
```

> [!TIP]
> Keep the marker short and on a single line (preferring relative repository paths like `@.stampede/plan-<planId>.json` or an absolute path). Relative `@path` markers are resolved against the Leader's own folder first, then the run's repository. Have the Leader print it as the final line of its reply. For troubleshooting plan markers, see [Plan marker not picked up](../README.md#plan-marker-not-picked-up) in the README.

---

## 2. Harness Flag Mapping & Model Isolation

Stampede translates the abstract `model` and `effort` task properties into CLI command-line arguments when launching worker processes inside Herdr panes.

### CLI Flag Translation Matrix

| Harness | Normalized Kind | Model Flags | Reasoning Effort Flags | Example Generated Command Line |
|---|---|---|---|---|
| **Claude Code** | `claude` | `--model <model>` | N/A | `claude --model sonnet` |
| **Codex CLI** | `codex` | `-m <model>` | `-c model_reasoning_effort=<effort>` | `codex -m gpt-5-codex -c model_reasoning_effort=high` |
| **Antigravity CLI** | `agy` (alias `antigravity`) | `--model <model>` | N/A *(placed before `-i`)* | `agy --model gemini-3.8-flash -i` |
| **Generic / Other** | Any other kind | None | None | *(launches default harness flags, warning logged)* |

- **Antigravity flag positioning:** Antigravity interactive sessions require `-i` (`--prompt-interactive`). When model flags are supplied, Stampede inserts `--model <model>` **before** the `-i` parameter.
- **Unknown harnesses:** If a task specifies a `model` for an unsupported or unverified harness kind, Stampede does not fail; it emits a non-fatal warning and launches the harness with default arguments.

### Fallback Model Stripping Rule

> [!IMPORTANT]
> **A fallback harness NEVER inherits the original model or effort settings.**

Models and reasoning parameters are strictly provider-specific:
- Anthropic model names (e.g., `sonnet`, `opus`) are invalid arguments for `codex` or `agy`.
- Codex reasoning parameters (`-c model_reasoning_effort=high`) are invalid for `claude` or `agy`.

When a task fails over to an alternative harness (either automatically or manually), Stampede explicitly sets `model: undefined` and `effort: undefined` for the new process. The fallback agent launches using its own native default configuration (or the run-level default configured for that harness).

---

## 3. Herdr Mod UI & Operational Workflows

The Stampede Herdr GPUI mod (`herdr-app/mods/stampede/main.js`, opened with `Cmd+Shift+S`) provides visual management of models and usage limits:

### Setup Dialog Controls (`Cmd+Shift+S`)

1. **Default Model Chips:**
   - In the coordinator setup dialog, each configured worker harness row contains a clickable model chip.
   - Clicking cycles sequentially through: `(default)` → preset options → back to `(default)`.
     - **`claude` presets:** `opus`, `sonnet`, `haiku`
     - **`codex` presets:** `gpt-5-codex`, `gpt-5`
     - **`agy` presets:** `(default)` (or user-customized string)
   - Configured defaults are saved in shared setup (`stampede.setup` under `defaultModels`).
   - **Resolution precedence:** Task-level `model` specifications in the plan always take precedence over run-level setup defaults.

2. **Auto-Failover Toggle (`autoFailover`):**
   - Configurable toggle in the setup view (defaults to **OFF**).
   - When **OFF**, workers encountering usage limits enter an alert state and wait for manual user confirmation before switching.
   - When **ON**, Stampede immediately initiates same-worktree failover upon detecting an exhausted limit.

3. **Show Dashboard Button ("Show dashboard"):**
   - When the setup dialog is opened (`Cmd+Shift+S`) in a space that contains an active live run (in the `planning` or `running` phase), a **Show dashboard** button appears near the top of the dialog.
   - Clicking **Show dashboard** focuses the existing dashboard pane if already open, or splits right of the Leader's pane to reopen the dashboard (or opens a new tab if the Leader pane was closed), and closes the setup overlay.
   - This provides a direct way to reopen or reload a run's dashboard at any time, such as after reinstalling or upgrading the mod, or if the dashboard pane was accidentally closed. (Pressing `Cmd+Shift+S` opens the setup dialog; clicking **Show dashboard** restores the live run's dashboard.)

### Live Dashboard Monitoring

1. **Model Column:**
   - Each worker row in the live task table displays: `id · harness · model` (e.g. `auth-api · claude · sonnet` or `metrics-ui · codex · default`).
   - If a task has transitioned due to failover, the row clearly reflects the lineage: `<current-harness> (was <previous-harness>)`.

2. **Usage-Limit Alerts (Yellow Rows):**
   - Background polling inspects the visible screen text of idle, blocked, or finished-without-commit worker panes (at most one check per worker every 15 seconds via `hc read --lines 40`).
   - When a usage limit is detected:
     - The limit event is stored in the run's limit book (`limits`).
     - A desktop notification fires with the parsed reset time.
     - The worker row turns **yellow**, displaying: `usage limit: <harness>, resets HH:MM`.

3. **Failover Action & Worktree Continuity:**
   - **Manual action:** When `autoFailover` is off, the yellow row presents a **`Switch to <fallback>`** button. If all fallbacks are exhausted, the button is replaced by `no fallback available`.
   - **Switching protocol:**
     1. The exhausted CLI process is cleanly terminated in its pane (`Ctrl-C` twice, then `exit`).
     2. The fallback harness is launched in the **identical worktree directory** and **same space**.
     3. Prior `model` and `effort` arguments are stripped.
     4. A specialized resumption prompt is supplied to the replacement agent:
        > *"A previous agent (<old harness>) hit a usage limit partway through this task. Run `git status` and `git diff`, keep any good in-progress work, and continue. Do not reset the worktree."*
   - **2-switch cap:** To prevent circular failover loops between quota-constrained harnesses, Stampede limits failovers to a maximum of **2 switches per task**.
   - **Repository & worktree safety:** Failover adheres to the no-workers-in-home rule using the resolved run repository: a replacement harness is never opened in the user's home folder or in a non-existent worktree path. If it would, failover is blocked and displays `no fallback available` with the reason instead.
   - **Subsequent round protection:** When dispatching new tasks in later rounds, Stampede consults the limit book and routes tasks away from exhausted harnesses.

4. **Leader Usage-Limit Warning:**
   - If the Leader agent terminal hits a usage limit, the dashboard displays a prominent red banner: `Leader hit usage limit, resets HH:MM` and emits a notification.
   - **The Leader is never switched automatically.** Because the Leader holds the active project discussion, requirement clarifications, and task DAG context, automatic replacement could corrupt the planning state.

5. **Dashboard Header Status Labels:**
   The coordinator header displays live monitoring status after the "last read" timestamp:
   - `"screen only, Leader working"`: Herdr is reading visible screen output while the Leader is active.
   - `"waiting: <reason>"`: Polling is temporarily waiting on active operations (e.g. `waiting: worker running` or `waiting: dispatching`).
   - `"marker pending"`: A valid plan marker has been identified on screen and queued for dispatch.
   - `"marker launched (<planId>)"`: The marker matches a previously dispatched plan `<planId>`. Dispatched marker identities are tracked before file reads, preventing redundant parsing or spurious "unreadable" warnings.

---

## 4. Limit Detection Engine Details

The usage-limit detection engine (`herdr-app/mods/stampede/lib/limits.js`) operates under strict runtime constraints:

- **Scan window:** Scans only the trailing ~25 non-empty lines of visible screen text.
- **Pattern matching:**
  - **Claude:** `Claude usage limit reached`, `5-hour limit reached`, `weekly limit reached`, `You've hit your limit`.
  - **Codex:** `You've hit your usage limit`, `usage limit has been reached`, `Rate limit reached`.
  - **Antigravity / Gemini:** `RESOURCE_EXHAUSTED`, `You have exhausted your capacity`, `quota exceeded`.
- **False-positive rejection:** Lines containing code constructs (`=`, `(`, `{`, `//`, `#`), quotation marks around the trigger phrases, or diff/editor line gutters (`+`, `-`, `|`, `123 `) are ignored.
- **Reset time parsing:** Recognizes time formats such as `"resets 3pm"`, `"resets at 15:00"`, `"try again in 2h 13m"`, and timezone-annotated strings like `"reset at 3:30 PM (Europe/London)"` (a timezone suffix is accepted but ignored, and the time is read as local time). Unparseable or absent times default to a 60-minute window.
- **Limit Book (`createLimitBook`):** Keeps an in-memory and serialized registry of exhausted harnesses per run, with automatic expiry once reset times pass.

---

## 5. Limitations & Operational Constraints

1. **Screen text reading:** Detection relies on the rendered CLI screen output. Custom CLI forks, unhandled language locales, or drastic upstream wording changes in provider CLIs may evade detection.
2. **Best-effort reset timestamps:** Providers do not supply structured JSON over terminal screens; reset times are extracted via heuristics and local wall-clock time. If a provider outputs ambiguous times, Stampede applies the default 60-minute cooldown.
3. **Loss of agent conversation memory:** While all filesystem edits, staged changes, and git commits are 100% preserved in the worktree, the replacement harness begins with a fresh conversation session.
4. **No Leader failover:** The Leader agent must be manually monitored. If the Leader exhausts its quota, the user should wait for the reset time or begin a new run with an alternate Leader harness.
