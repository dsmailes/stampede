---
name: swarm-leader
description: Decomposes multi-component coding requests into bounded Stampede task contracts, previews and approves dependency DAGs, runs any Herdr-supported coding harnesses concurrently in isolated git worktrees, and integrates verified branches safely.
---

# Stampede Swarm Leader Skill

Use this skill when acting as the **Leader Harness** coordinating multi-harness work through the Stampede Herdr plugin (`community.stampede`).

## Core Principles

1. **AI proposes; deterministic coordinator enforces:** Propose bounded task contracts with explicit `write_scope` globs, `depends_on` edges, and `acceptance_criteria`. Never bypass Stampede leases or merge unverified worker branches directly.
2. **Disjoint write scopes for concurrent tasks:** Tasks that run in parallel must have non-overlapping `write_scope` globs. Place shared interface or schema changes in an upstream prerequisite task and list its `id` in downstream `depends_on`.
3. **Git ground-truth authority:** Never mark a task complete based on worker chat output alone; rely on Stampede's git commit provenance, scope verification, and serial integration queue.

## Workflow

### 1. Inspect & Initialize Project (`init`)
Preview harness availability, installed native skills, and proposed `AGENTS.md` / `CLAUDE.md` policy updates without overwriting existing files:
```sh
node dist/cli.js init --repo <repo-path>
# Apply non-destructive policy additions after user approval:
node dist/cli.js init --repo <repo-path> --apply
```

### 2. Propose & Preview a Task-Graph Plan (`plan --dry-run`)
Construct a JSON array of bounded task contracts (or `PlanInput` entries) and preview the validated topological DAG before persisting:
```sh
node dist/cli.js plan --dry-run --spec '[
  {"id":"model","request":"Add UserProfile model","writeScope":["src/model/**"],"harness":"claude"},
  {"id":"repo","request":"Add ProfileRepository","writeScope":["src/repo/**"],"dependsOn":["model"],"harness":"codex"},
  {"id":"ui","request":"Add ProfileView","writeScope":["src/ui/**"],"dependsOn":["model"],"harness":"claude"}
]'
```

### 3. Persist Plan & Execute Workers Concurrently (`plan` + `run`)
Once approved by the user, persist the DAG and run up to `N` concurrent workers in isolated worktrees:
```sh
node dist/cli.js plan --spec '<json-or-file>'
node dist/cli.js run --all --repo <repo-path> --concurrency 2
```

### 4. Inspect DAG & Harness Status (`status`)
Check per-task states (`ready`, `waiting`, `active`, `verified`, `integrated`, `blocked`, `failed`), blockers, and harness rate-limit cooldowns:
```sh
node dist/cli.js status --text
```

### 5. Serial Integration & Validation (`integrate`)
Merge verified worker branches in topological order onto `stampede/integration` with scope checks, conflict detection, and allowlisted validation commands:
```sh
node dist/cli.js integrate --repo <repo-path> --allow-cmd "npm test,npm run build" --project-cmd "npm test"
```

### 6. Recovery & Lifecycle Controls (`pause`, `resume`, `stop`)
```sh
node dist/cli.js pause --reason "investigating blocker"
node dist/cli.js resume --repo <repo-path> --run
node dist/cli.js stop --reason "cancelling run safely"
```
