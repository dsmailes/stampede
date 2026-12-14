# Resources & Locks

Some things can only be used by one run at a time: an iOS simulator, an Android emulator or device,
a dev-server port, a browser profile, a test database, a piece of hardware. When two Stampede runs
in different Herdr spaces (or Stampede and another tool) use the same one, they break each other's
builds and tests.

**Principle:** Stampede passes each run its resources and provides the lock. The repository defines
what a resource is and how to start and stop it.

Stampede never boots, shuts down or picks a simulator, emulator or port for you, and never chooses
one because it happens to be free or running. It only:

1. lets the plan name the resources a run uses,
2. writes those values into every worker prompt, together with the lock command, and
3. ships a small lock script, `stampede-lease`, that any project or worker can use.

> UI and prompt wording quoted below may differ slightly from the shipped text. The behaviour is
> what matters.

---

## 1. The plan `resources` field

A plan may set an optional top-level `resources` object that maps a name to a string value:

```json
{
  "planId": "round-7",
  "approvedByUser": true,
  "resources": {
    "simulator": "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E",
    "port": "3001"
  },
  "tasks": [
    {
      "id": "ios-tests",
      "harness": "claude",
      "title": "Fix login tests on simulator {{resource:simulator}}",
      "request": "Run the UI tests on simulator {{resource:simulator}} and the API on port {{resource:port}}.",
      "write_scope": ["App/**", "AppTests/**"]
    }
  ]
}
```

Validation rules (anything else is a plan validation error):

| Part | Rule |
|---|---|
| Name | Starts with a letter, then letters, digits, `_` or `-`; at most 40 characters (`/^[A-Za-z][A-Za-z0-9_-]{0,39}$/`). |
| Value | A string of 1–200 characters, with no newline and no backslash. |

### Placeholders: `{{resource:NAME}}`

In a task's `title` or `request`, `{{resource:NAME}}` is replaced with the value while the plan is
validated. Every later prompt for that task (first dispatch, **Relaunch** and usage-limit failover)
therefore carries the concrete value, not the placeholder. For a range resource, `{{resource:NAME}}`
resolves to the value assigned to that task, and the task must list `NAME` in `needs` (see
[Section 2](#2-task-needs-and-resource-ranges)). A placeholder whose NAME is not in `resources` is a
validation error that lists the known names.

The Leader is told about this: if the repository documents exclusive resources (simulators,
emulators, devices, ports, test databases), it lists the ones the plan uses in `resources`, refers to
them as `{{resource:NAME}}`, and never chooses one just because it is free or running. Document your
project's resources (in `AGENTS.md`, the README or a commands file) so the Leader can find them.

### What workers see

When a run has resources, each worker prompt gets two extra lines, roughly:

> Resources for this run (use only these; never another run's or project's): simulator=14BD4FAE-…, port=3001
>
> Run every command that uses one under its host-wide lock:
> `sh <leaseScript> --root <root> <lockName> -- <command>`. Sandboxed harnesses need write access to
> `<root>`.

`<leaseScript>` is the installed copy of the script,
`~/.config/herdr-app/mods/stampede/bin/stampede-lease` (the CLI uses the copy inside this package,
`herdr-app/mods/stampede/bin/stampede-lease`). `<root>` is the lock folder described below. The run
keeps its resources, so Relaunch and failover reuse the same values.

Plans without `resources` behave exactly as before: no extra prompt lines, no header, no notices.

---

## 2. Task `needs` and resource ranges

### Task `needs`

A task may set an optional `needs` array listing plan-level resource names from `resources`:

- Two tasks that need the same concrete resource value never run at the same time. The later task
  waits and starts once the earlier one finishes.
- Every name in `needs` must exist in the plan's top-level `resources` object; unknown names are
  rejected when the plan is validated.
- Plans without `needs` behave as before.

### Resource ranges

A resource value can be an inclusive integer range such as `"3001-3009"` (at most 64 values):

- Each task that lists the range in `needs` gets its own value from the range (for example `3001`,
  then `3002`, and so on).
- Inside that task's `title` and `request`, `{{resource:NAME}}` resolves to the value assigned to
  that task, and its worker prompt and lock name use that concrete value.
- If more tasks need the range than there are values in it, later tasks wait until an earlier task
  finishes and frees its value.
- Any task that uses a range placeholder (`{{resource:NAME}}`) must list `NAME` in its `needs`
  array; otherwise plan validation fails.

Note: any resource value shaped like `A-B` (integers separated by a hyphen) is treated as a range
and must be valid (start no greater than end, at most 64 values). Values such as `2024-01` or
`1-100` are therefore rejected when the plan is checked, even if no task needs them, so plans that
used such values as plain strings must change them.

### Example

```json
{
  "planId": "round-8",
  "approvedByUser": true,
  "resources": {
    "simulator": "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E",
    "port": "3001-3009"
  },
  "tasks": [
    {
      "id": "login-ui",
      "harness": "claude",
      "title": "Fix login flow on {{resource:simulator}}",
      "request": "Run the UI tests on {{resource:simulator}} against port {{resource:port}}.",
      "write_scope": ["App/Login/**"],
      "needs": ["simulator", "port"]
    },
    {
      "id": "checkout-ui",
      "harness": "codex",
      "title": "Fix checkout flow on {{resource:simulator}}",
      "request": "Run the UI tests on {{resource:simulator}} against port {{resource:port}}.",
      "write_scope": ["App/Checkout/**"],
      "needs": ["simulator", "port"]
    },
    {
      "id": "api-e2e",
      "harness": "agy",
      "title": "Add API e2e test on port {{resource:port}}",
      "request": "Start the server on port {{resource:port}} and run the e2e suite.",
      "write_scope": ["server/e2e/**"],
      "needs": ["port"]
    }
  ]
}
```

In this plan, `login-ui` and `api-e2e` can run in parallel: `login-ui` gets `simulator` and port
`3001`, while `api-e2e` gets port `3002`. `checkout-ui` also needs `simulator`, so it waits until
`login-ui` finishes before starting.

---

## 3. Lock names and the lock folder

**Lock name** for a resource is `<name>-<value>`, with every character outside `[A-Za-z0-9_.-]`
replaced by `_`, cut to 100 characters.

| Resource | Lock name |
|---|---|
| `simulator` = `14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E` | `simulator-14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E` |
| `android` = `emulator-5554` | `android-emulator-5554` |
| `port` = `3001` | `port-3001` |
| `db` = `postgres://localhost/app_test` | `db-postgres___localhost_app_test` |

`simulator-<UDID>` is the same name that existing per-project simulator lock scripts use, so
Stampede's locks and those scripts block each other correctly as long as they share a folder.

**Lock folder** (first match wins):

1. `$STAMPEDE_LEASE_ROOT`, if set;
2. `leaseRoot` in the saved Stampede setup, if set (Herdr.app only; there is no setup UI for it yet,
   so edit the saved setup by hand. The CLI skips this step);
3. `~/.herdr/leases`.

All runs and tools that should exclude each other must use the same folder. If your projects already
lock devices under a shared folder, set `leaseRoot` (or `STAMPEDE_LEASE_ROOT`) to that folder.

### On-disk format

A held lock is a directory `<root>/<lockName>.lease/`, created with an atomic `mkdir`. It contains
an `owner` file:

```text
resource=simulator-14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E
pid=48213
acquired_at=2026-11-17T09:42:05Z
command=xcodebuild test -scheme App ...
```

Any tool that writes this format interoperates with `stampede-lease`.

---

## 4. `stampede-lease`

A self-contained POSIX `sh` script with no dependencies beyond macOS/Linux base tools. The Herdr mod
installer copies it to `~/.config/herdr-app/mods/stampede/bin/stampede-lease`. Stampede puts no
command on your `PATH`, so call it with `sh <path>`; the exec bit does not matter.

```text
stampede-lease [--root DIR] [--timeout SECONDS] NAME -- COMMAND [ARG...]
stampede-lease --status [--root DIR]
```

- Acquires the lock `NAME`, runs `COMMAND`, releases the lock, and exits with `COMMAND`'s status.
- `--root`: lock folder. Default: `$STAMPEDE_LEASE_ROOT`, else `$HOME/.herdr/leases`. The script
  does not read the Stampede setup, which is why worker prompts always pass `--root` explicitly.
- `--timeout`: how long to wait for the lock, in seconds. Default: 1800.
- `NAME` may only contain `[A-Za-z0-9_.-]`; anything else exits with status 2.
- The root is created if it is missing and checked for write access before waiting. If it is not writable, the script exits 1
  with a message asking you to grant write access to the root.
- While waiting, it prints the holder's pid and command once.
- A lock whose owner pid is no longer running is reclaimed (renamed aside, then removed). A lock
  with a missing or malformed `owner` file is **never** reclaimed; it is reported so you can inspect
  and remove it yourself.
- On timeout it exits 1 and prints the owner record.
- `INT`, `TERM` and `HUP` are forwarded to the command; the lock is always released on exit.

`--status` lists held locks (name, pid, `alive`, `dead` or `malformed`, acquired_at) and changes
nothing:

```sh
sh ~/.config/herdr-app/mods/stampede/bin/stampede-lease --status --root ~/.herdr/leases
```

### Sandbox write access

The lock lives outside the worktree. Harnesses that sandbox file writes (for example a workspace-only
write mode) must be allowed to write to the lock folder, or `stampede-lease` stops immediately with
the "grant write access" message. Add the folder to the harness's writable paths, or run the locked
command with the permission the harness asks for.

---

## 5. Cross-run notice (warn only)

Each run's dashboard shows a muted header line when the run has resources, roughly
**Resources: simulator=14BD…, port=3001**.

If another *live* run in a different space has a resource with the same lock name, the dashboard
shows a yellow notice, roughly **Resource also used by another run: simulator 14BD… (space
&lt;name&gt;)**. Both dashboards show it. Ended runs do not count.

The notice is a warning only. Stampede never holds dispatch, reassigns tasks or changes resources
because of it; the lock is what keeps the two runs from colliding. Change one plan's `resources` if
the runs should really use different devices or ports.

---

## 6. Examples

### iOS simulator

Plan:

```json
"resources": { "simulator": "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E" }
```

Worker command:

```sh
sh ~/.config/herdr-app/mods/stampede/bin/stampede-lease --root ~/.herdr/leases \
  simulator-14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E -- \
  xcodebuild test -scheme App -parallel-testing-enabled NO \
    -destination 'platform=iOS Simulator,id=14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E'
```

### Android emulator (or device) serial

Plan:

```json
"resources": { "android": "emulator-5554" }
```

Worker command:

```sh
sh ~/.config/herdr-app/mods/stampede/bin/stampede-lease --root ~/.herdr/leases \
  android-emulator-5554 -- \
  env ANDROID_SERIAL=emulator-5554 ./gradlew connectedDebugAndroidTest
```

### Web dev-server port

Plan:

```json
"resources": { "port": "3001" }
```

Worker command (the server only lives as long as the lock):

```sh
sh ~/.config/herdr-app/mods/stampede/bin/stampede-lease --root ~/.herdr/leases \
  port-3001 -- \
  sh -c 'PORT=3001 npm run dev & server=$!; npx wait-on http://localhost:3001 && npm run e2e; status=$?; kill $server; exit $status'
```

### Wrapping an existing repo script

If your repository already has a wrapper such as `scripts/with-simulator.sh <UDID> -- <command>`
that boots the device and runs a command, keep it as the place that knows how to start and stop the
simulator, and let `stampede-lease` do only the locking step:

```sh
#!/bin/sh
# scripts/with-simulator.sh <UDID> -- <command> [args...]
set -eu
udid=$1; shift
[ "${1:-}" = "--" ] && shift

lease="$HOME/.config/herdr-app/mods/stampede/bin/stampede-lease"
root="${STAMPEDE_LEASE_ROOT:-$HOME/.herdr/leases}"

exec sh "$lease" --root "$root" "simulator-$udid" -- \
  sh -c 'xcrun simctl boot "$1" 2>/dev/null || true; shift; exec "$@"' sh "$udid" "$@"
```

Point the repository's docs at this wrapper and the simulator id it should use, and the Leader
will put that id in the plan's `resources`. Because the lock name is `simulator-<UDID>` and the
folder is shared, runs that call the wrapper and runs that call `stampede-lease` directly exclude
each other.

---

## Not yet

- Per-space default resources in the setup view.
