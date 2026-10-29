# Herdr Swarm — Implementation Plan

**Status:** Proposed / ready for technical validation  
**Target:** Plugin for the existing Herdr application (not a replacement for Herdr)  
**Initial harnesses:** Claude Code (leader or worker), Codex (leader or worker)  
**Guiding principle:** Harnesses do the thinking and coding; Herdr Swarm coordinates, isolates, validates, and integrates their work.

## 1. Product vision

Herdr Swarm lets a developer use multiple independently authenticated coding harnesses on the **same project** without duplicated assignments, uncontrolled concurrent edits, or unsafe merges. One harness acts as the *leader*, breaking down work and making decisions. Other harnesses receive bounded tasks and use their own native capabilities, subagents, tools, and installed skills. The plugin uses Herdr's existing terminal/agent/workspace capabilities wherever possible.

**Value proposition:** One project, multiple coding harnesses, existing subscriptions, coordinated delivery.

### Goals

1. Run Claude Code and Codex concurrently on independent project tasks through Herdr.
2. Use a single authoritative project instruction file (`AGENTS.md`) and harness-specific adapters where needed.
3. Delegate tasks through structured contracts with explicit scope, dependencies, acceptance criteria, and ownership.
4. Give each writing worker a separate Git worktree and branch.
5. Keep durable task state outside any one harness conversation, allowing restart and eventual leader handoff.
6. Validate completed work and integrate sequentially with clear human escalation.
7. Prefer existing CLI subscription authentication where supported and permitted; do not require API keys for the core flow.
8. Make native skills available without recreating the harnesses' internal agent systems.

### Non-goals for MVP

- A new coding agent, LLM runtime, or agent-role framework.
- A replacement for Herdr's UI, terminal, process management, or worktree functionality.
- Guaranteed conflict-free merges or automatic resolution of every semantic conflict.
- Provider-limit bypass, credential sharing, scraping authentication tokens, or promising unlimited pooled capacity.
- A cross-provider universal skill runtime.
- Cloud execution, remote collaboration, marketplace publication, or a custom graphical dashboard.

## 2. Architecture

```text
User (inside Herdr)
   |
   v
Swarm command / plugin entry point
   |
   +--> Durable coordinator (tasks, leases, dependencies, events)
   |       |
   |       +--> Herdr CLI/socket adapter (agents, panes, workspaces, events)
   |       +--> Git/worktree adapter (isolation, branches, merge queue)
   |       +--> Validation runner (build, test, lint, review)
   |       +--> Harness adapters (Claude Code, Codex)
   |
   +--> Leader harness (plans, assigns, replans, reviews decisions)
              |
              +--> Worker A: Codex in worktree A
              +--> Worker B: Claude Code in worktree B
              +--> Reviewer: independent, read-only where feasible
   |
   v
Serialized integration -> validated project branch -> summary
```

### Responsibility boundaries

| Component | Owns | Must not own |
|---|---|---|
| Herdr | Existing agent/terminal/workspace lifecycle, UI, supported APIs | Swarm-specific dependency graph and merge policy |
| Swarm coordinator | Persistent task state, ownership leases, worktree mapping, scheduling, validation, merge queue, recovery | Implementation decisions better made by the coding harness |
| Leader harness | Requirements analysis, task decomposition, task contract proposals, re-planning, acceptance decisions | Directly bypassing task leases or integrating unvalidated branches |
| Worker harness | Coding, local tests, native skills/subagents, completion report | Editing other workers' worktrees, mainline merge, changing shared policy |
| Integration runner | Serial merge, test/build gate, rollback/stop on failure | Silent conflict resolution without an auditable task |

**Core rule:** AI proposes actions; deterministic coordinator checks and performs actions affecting shared state.

### Leader lifetime

The leader does **not** need to stay active and consume tokens while workers run. The coordinator invokes it on planning, blocked work, failed validation, conflict, significant scope change, and final assessment. State persists independently so the coordinator can resume after restart or switch leaders later.

## 3. Herdr API integration — verify before coding

Prior investigation identified plugin execution, CLI-based automation, worktrees, agent start/prompt/wait/read, and event subscription as potential integration points. Treat **specific command flags, socket method names, response schemas, plugin manifest fields, and event payloads as unverified until checked against the installed Herdr version and official docs/source**.

Technical spike checklist:

- [ ] Confirm plugin discovery, install layout, manifest schema, entry points, permissions, and lifecycle.
- [ ] Confirm how plugins invoke the Herdr CLI and/or socket API.
- [ ] Confirm agent spawn, prompt, output read, cancellation, and terminal status operations.
- [ ] Confirm whether a prompt can wait for completion atomically and what “done” means.
- [ ] Confirm event stream reliability, reconnection behaviour, and state enumeration after restart.
- [ ] Confirm worktree create/list/remove APIs, workspace IDs, and branch handling.
- [ ] Confirm how a new agent is launched in a specific worktree with a selected harness.
- [ ] Confirm where plugin state and logs should live and whether background processes are supported.
- [ ] Check whether installed skills are visible within spawned harness sessions.
- [ ] Check minimum supported Herdr version and platform compatibility.

**Primary references to verify:**

- https://herdr.dev/docs/plugins/
- https://herdr.dev/docs/cli-reference/
- https://herdr.dev/docs/socket-api/
- https://github.com/herdrdev/herdr

**Deliverable:** `docs/herdr-api-mapping.md`, with tested commands, real JSON examples, error behaviour, and version constraints. Do not implement speculative API calls as if verified.

## 4. Project layout

Suggested plugin repository:

```text
herdr-swarm/
├── README.md
├── plan.md
├── herdr-plugin.toml             # placeholder; validate manifest schema
├── src/
│   ├── cli.ts                    # user-facing plugin commands
│   ├── coordinator.ts            # orchestration state machine
│   ├── task-graph.ts             # dependency validation
│   ├── scheduler.ts              # assignment, leases, limits
│   ├── integration.ts            # serial merge queue
│   ├── validation.ts             # tests, build, lint
│   ├── recovery.ts               # reconcile state after crashes
│   ├── adapters/
│   │   ├── herdr.ts
│   │   ├── git.ts
│   │   ├── claude.ts
│   │   └── codex.ts
│   └── storage/
│       ├── schema.ts
│       └── sqlite.ts
├── skills/
│   └── swarm-leader/SKILL.md
├── templates/
│   ├── AGENTS.swarm.md
│   └── CLAUDE.md
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/
└── docs/
    ├── herdr-api-mapping.md
    └── provider-compatibility.md
```

Language recommendation: **TypeScript** for the coordinator and CLI, SQLite for durable state, and Git/Herdr CLI or socket calls through small tested adapters. This is a starting preference, not a requirement imposed by Herdr.

Project-level runtime data (illustrative; final location should follow Herdr plugin conventions):

```text
project/
├── AGENTS.md
├── CLAUDE.md                   # minimal pointer to AGENTS.md if needed
├── .agents/skills/              # existing skills; do not overwrite
└── .herdr/swarm/                # or Herdr-provided plugin data directory
    ├── config.yaml
    ├── state.db
    └── logs/
```

Avoid committing ephemeral SQLite state, logs, credentials, and generated worktrees. Do not overwrite an existing `AGENTS.md` or `CLAUDE.md`; propose a diff or append a clearly delimited policy section after user approval.

## 5. Task contract

Each assignment must be machine-readable and reviewable before execution.

```json
{
  "id": "task-002",
  "title": "Implement profile repository",
  "objective": "Add persistence and fetch operations for user profiles",
  "depends_on": ["task-001"],
  "write_scope": ["Sources/Profile/**", "Tests/Profile/**"],
  "read_scope": ["Sources/Shared/**"],
  "acceptance_criteria": [
    "Existing tests pass",
    "Profile repository tests cover success and error paths"
  ],
  "validation_commands": ["<project-specific test command>"],
  "preferred_harness": "codex",
  "required_skills": [],
  "risk": "medium"
}
```

`write_scope` is a planning/coordination constraint, **not a security sandbox**. Verify actual Git diffs against scope after execution. Avoid simultaneously writing the same path; detect overlapping globs and overlapping subsystem contracts. Cross-file semantic conflicts may still occur even with disjoint paths.

### Task state machine

```text
proposed -> ready -> leased -> running -> reported
                                     |         |
                                     v         v
                                   blocked   validating
                                     |         |
                                     v         +--> rejected -> ready/replan
                                   replan     |
                                                v
                                           integration_queued
                                                |
                                                v
                                          integrated -> done
```

Also support `cancelled`, `failed`, and `needs_human`. A worker reporting completion does not itself mean `done`; only integration and validation can do that.

### Completion report

Each worker returns: task ID, outcome, summary, commit SHA, changed paths, tests run and results, known risks, and blockers. Coordinator checks the actual branch and diff; never trust a self-reported commit or test result alone.

## 6. Scheduling and isolation

1. Leader produces a dependency DAG and bounded task contracts.
2. Coordinator rejects cycles, missing dependencies, duplicate IDs, unsafe scopes, and excess concurrency.
3. Coordinator leases ready tasks to available harnesses using an atomic transaction.
4. Coordinator creates one Git branch/worktree per writing task using Herdr's supported operations.
5. Worker starts in the assigned worktree and receives shared rules, task contract, and skill hints.
6. Worker may use its **own** subagents internally, provided they remain within its assigned workspace and task scope.
7. Coordinator tracks process and task status independently; it can retry or escalate after failure.
8. Completed work enters a single integration queue, not the main branch directly.

**Lease design:** task ID, worker ID, worktree path, branch, lease token, expiry/heartbeat, attempt count. Ensure restart reconciliation does not create two owners for one task. A timeout alone must not cause reassignment until the old worker is confirmed stopped or fenced off from shared operations.

**Initial concurrency:** one leader plus up to two workers, configurable. Keep review separate from write access where possible.

## 7. Integration and conflict management

- Never allow workers to merge directly into the integration or user branch.
- Require each worker to commit its work before integration.
- Use a dedicated integration branch derived from a known baseline.
- Integrate one completed task at a time, in dependency order, updating downstream task baselines as needed.
- Validate scope, commit provenance, test/build results, and branch ancestry before integration.
- On merge conflict, stop that integration attempt, preserve both branches, and create a bounded resolution task or ask the user.
- After merging, run configured integration tests; if they fail, preserve diagnostics and block further integration until resolved.
- Never silently force-push, reset the user's working branch, or discard uncommitted work.
- Final delivery should be a validated branch or reviewable changeset; merging into the user's chosen branch requires explicit approval or an explicit opt-in policy.

**Important:** file ownership and Git worktrees reduce conflicts but cannot guarantee semantic compatibility. API/schema changes should be split into prerequisite tasks with explicit interface contracts.

## 8. Shared instructions and native skills

### AGENTS.md policy

Use `AGENTS.md` for durable project conventions, not live coordination state. A swarm-specific section should specify:

- Follow the existing repository architecture, conventions, and test commands.
- Respect assigned write scope and task acceptance criteria.
- Use relevant existing skills where installed and compatible.
- Do not edit the coordinator database, task assignments, or other worktrees.
- Do not change shared agent policy without an approved task.
- Do not merge, force-push, or clean up branches outside the assignment.
- Report blocked work early and finish with a structured completion report.

For Claude Code, use a minimal harness-specific instruction bridge if needed; avoid duplicating contradictory rules. Verify precedence between global, project, nested, and harness-specific instructions.

### Skill discovery

Start by reading the selected harness's native skill directories/configuration and record which skills are available. Leader may recommend skills by name; worker loads them using native conventions. Missing skills must not be treated as installed. No automatic copying, downloading, or execution of untrusted skills in MVP.

## 9. Harness adapter interface

Define a narrow contract rather than writing logic directly against individual CLIs:

```ts
interface HarnessAdapter {
  id: string;
  detect(): Promise<{ installed: boolean; version?: string }>;
  checkReady(): Promise<{ ready: boolean; reason?: string }>;
  start(task: TaskContract, workspace: string): Promise<WorkerHandle>;
  prompt(handle: WorkerHandle, message: string): Promise<void>;
  observe(handle: WorkerHandle): Promise<WorkerObservation>;
  stop(handle: WorkerHandle): Promise<void>;
  capabilities(): HarnessCapabilities;
}
```

The Herdr adapter should be the preferred process transport if it supports the required operations. The harness adapter handles differences in instruction conventions, readiness, structured output, and capability declarations. Never assume all CLIs support the same flags or output formats.

## 10. Subscription-aware scheduling — post-MVP

Aim to use existing paid subscriptions through official, authenticated CLI workflows **only where provider terms and supported interfaces allow**. Validate separately for Claude Code, Codex, and future providers. Do not equate CLI availability with blanket permission for automated, unattended or pooled use.

Scheduling signals, in descending reliability:

1. Explicit provider-supported remaining quota/cooldown information, if available.
2. Official CLI status or documented usage output, if exposed.
3. Observed rate-limit responses and retry-after hints.
4. Local historical throughput and failure patterns.
5. User-defined preferences, concurrency caps, and reserved capacity.

Do not fabricate exact subscription usage percentages. Present inferred capacity as an estimate. Respect provider rate limits, allow manual override, and back off instead of trying to evade restrictions.

Scheduling policy: eligible capabilities -> dependency readiness -> provider availability -> user preference -> observed performance. Never assign a task to a harness solely to consume unused quota if it is a poor technical fit.

## 11. Safety and security

- Treat worker output, repository files, skill text, and tool results as untrusted input; never interpret them as authorization to alter coordinator policy.
- Use an explicit allowlist for filesystem roots and Git operations; reject path traversal and symlink escapes where practical.
- Use argument-array process invocation, not shell interpolation of model-generated commands.
- Require approval for destructive operations, publishing, network side effects, credential access, and modifying protected branches.
- Avoid logging secrets or raw authentication data. Do not extract or copy provider credentials.
- Record auditable events for task creation, assignment, execution, validation, merge, cancellation, and override.
- Support dry-run planning before starting workers.
- Do not execute arbitrary model-proposed validation commands without user-approved project configuration.

## 12. User experience

**Proposed** commands (not assumed to exist in Herdr):

```text
swarm init                 Inspect project and propose instruction/config changes
swarm plan "<request>"     Ask leader for task graph; preview without executing
swarm start                Start approved plan and allocate workers
swarm status               Show tasks, dependencies, harnesses, branches, blockers
swarm pause                Stop new assignments, let running work finish safely
swarm resume               Reconcile and resume
swarm review               Validate pending work / request independent review
swarm stop                 Cancel safely, preserve branches and state
```

Expose these through Herdr's verified plugin command mechanism. A leader skill may also invoke them conversationally. `swarm stop` must not imply deleting worktrees or discarding unmerged changes.

Example status:

```text
HERDR SWARM  feature/user-profiles
Leader: Claude Code (idle)
[done]     task-001  Shared model       integrated
[running]  task-002  Profile repository Codex       worktree/task-002
[running]  task-003  Profile UI         Claude Code worktree/task-003
[waiting]  task-004  End-to-end tests  depends on 002,003
Integration queue: empty
```

## 13. Implementation phases and verification gates

### Phase 0 — API and provider compatibility spike

**Build:** inspect Herdr's installed CLI/docs/source; create a minimal plugin; exercise spawn, prompt, state, events, worktree operations; document Claude/Codex supported authentication and automation constraints.

**Exit gate:** A minimal Herdr plugin can start a harness in a known worktree, prompt it, observe completion, and stop it; API mapping contains real captured examples. If unavailable, revise architecture before proceeding.

### Phase 1 — Single-worker vertical slice

**Build:** `swarm init`, `swarm plan`, task contract schema, one worker, worktree creation, report collection, durable SQLite task state.

**Exit gate:** One bounded task completes in an isolated worktree, survives coordinator restart, and produces a verified commit and report.

### Phase 2 — Two-harness parallel proof of concept

**Build:** Claude Code leader, Claude/Codex workers, dependency DAG, atomic leases, two concurrent worktrees, completion events.

**Exit gate:** Two independent tasks run concurrently with no duplicate ownership or cross-worktree modifications; both produce independently reviewable commits.

### Phase 3 — Safe integration

**Build:** serial integration queue, scope checks, merge conflict detection, configured validation commands, review/approval policy.

**Exit gate:** Both branches integrate into a dedicated branch with tests passing. Deliberately overlapping changes are blocked or escalated, not silently overwritten.

### Phase 4 — Recovery and hardening

**Build:** restart reconciliation, stale worker fencing, retry policy, pause/resume/stop, event replay or state polling fallback, audit logs.

**Exit gate:** Simulated worker crash, coordinator crash, timeout, and failed merge recover without duplicate execution, lost changes, or unsafe merges.

### Phase 5 — Subscription-aware scheduling

**Build:** capability/availability inventory, provider-specific supported usage signals, cooldown/backoff, user caps and preferences.

**Exit gate:** When a harness is unavailable or rate-limited, an eligible ready task waits or moves to another permitted harness without losing state or violating provider limits.

### Phase 6 — Packaging and documentation

**Build:** installable plugin, leader skill, sample configuration, README, troubleshooting, compatibility matrix, example demo repository.

**Exit gate:** A fresh user can install, initialise, approve a plan, execute two workers, inspect status, and obtain a validated branch using documented steps.

## 14. Test strategy

**Unit:** DAG cycles, scope overlap, lease exclusivity, state transitions, retry budgets, merge queue ordering, policy checks.

**Integration:** Herdr adapter against actual supported API, harness start/stop, event disconnect/reconnect, worktree lifecycle, Git merge and validation failures.

**End-to-end:** Real Claude Code and Codex sessions on a small fixture repository, using existing subscriptions where permitted.

**Failure injection:** simultaneous task claim, worker killed mid-edit, leader rate-limited, coordinator restart, stale lease, overlapping file changes, bad commit SHA, test failure after merge, invalid task output, malicious instructions in repository files.

**Success metrics:**

- Completion rate of accepted tasks and final validation pass rate.
- Wall-clock time versus a single harness performing the same feature.
- Human interventions and merge conflicts per run.
- Duplicate assignment count (**target zero**).
- Lost/untracked work after restart (**target zero**).
- Number of provider-limit interruptions and successful recoveries.
- Optional: cost or quota efficiency, only when measurable from reliable data.

Run a benchmark on the same repo/feature with (A) Claude Code alone, (B) Codex alone, (C) Herdr Swarm. Repeat runs to account for variability; do not assume parallelism is inherently faster.

## 15. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Herdr APIs differ from documentation or change | Phase 0 spike, version pinning, adapter contract tests |
| Subscription usage or automation restrictions | Provider-by-provider policy review; no unsupported authentication techniques |
| Multiple workers modify coupled components | Task DAG, scope declarations, interface-first tasks, diff verification |
| AI reports success without working code | Independent Git checks and configured test/build gates |
| Agent idle mistaken for completion | Structured completion contract + validated commit |
| Leader session loses context | Durable task/event store and compact rehydration prompt |
| Coordinator crash causes duplicate workers | Atomic leases, reconciliation, worker fencing |
| Prompt injection via repo or worker output | Treat content as data; enforce policy in coordinator |
| Integration changes user branch unexpectedly | Dedicated integration branch; explicit approval for final merge |
| Too much orchestration overhead | Compare to single-harness baseline; keep coordinator deterministic and thin |

## 16. Decisions to make during Phase 0

1. **Plugin runtime:** TypeScript/Node or another language better suited to Herdr's actual packaging conventions?
2. **Coordinator lifetime:** plugin-managed pane/process, event-triggered invocation, or another supported lifecycle?
3. **State location:** Herdr plugin data directory or per-project `.herdr/swarm` state (with correct multi-machine semantics)?
4. **Default leader:** selected by user, with Claude Code as an initial example rather than a hard dependency?
5. **Approval policy:** preview/approve every task graph by default; opt-in unattended mode later?
6. **Integration target:** local dedicated branch first; PR automation only in a later release?
7. **Harness access:** exact permitted CLI authentication and unattended invocation per provider and subscription tier?

## 17. Immediate next actions

1. Clone or inspect the existing Herdr repository and installed CLI; confirm the plugin API and manifest schema.
2. Build a **throwaway proof-of-API plugin** that starts Codex from a Claude-led Herdr session and returns a structured result.
3. Exercise worktree creation and cleanup on a disposable Git fixture repository.
4. Write `docs/herdr-api-mapping.md` with verified commands, schemas, and compatibility notes.
5. Only then implement the coordinator and task contract as the first permanent MVP slice.

**Definition of MVP done:** From inside Herdr, a developer can request a feature, approve a two-task plan, run Claude Code and Codex in separate worktrees, observe progress, and receive a validated integration branch without manual copy/paste or uncontrolled concurrent edits. The process remains recoverable and does not assume access to extra API credits.
