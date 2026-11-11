import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  RUNS_KEY,
  ACTIVE_KEY,
  LEGACY_KEY,
  migrateLegacy,
  listRuns,
  getRun,
  runForSpace,
  putRun,
  startRunInSpace,
  endRun,
  pollableRuns,
  resolveLeaderTerminal,
  recordRead,
  adoptLeaderRun,
} from "./runs.js";

function createMemoryStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get(key) {
      return map.get(key);
    },
    set(key, value) {
      if (value === undefined || value === null) {
        map.set(key, null);
      } else {
        map.set(key, value);
      }
    },
    delete(key) {
      map.delete(key);
    },
    raw() {
      return Object.fromEntries(map.entries());
    },
  };
}

describe("lib/runs.js", () => {
  describe("migrateLegacy", () => {
    test("migration: empty store does nothing", () => {
      const store = createMemoryStore();
      migrateLegacy(store);
      assert.deepEqual(listRuns(store), []);
      assert.equal(store.get(RUNS_KEY), undefined);
      assert.equal(store.get(ACTIVE_KEY), undefined);
      assert.equal(store.get(LEGACY_KEY), undefined);
    });

    test("migration: legacy only moves to runs and active[spaceId], clears legacy key, and is idempotent", () => {
      const legacyRun = {
        id: "run-legacy-1",
        spaceId: "space-10",
        phase: "planning",
        leader: "claude",
      };
      const store = createMemoryStore({
        [LEGACY_KEY]: legacyRun,
      });

      migrateLegacy(store);

      assert.equal(store.get(LEGACY_KEY), null);
      assert.deepEqual(getRun(store, "run-legacy-1"), legacyRun);
      assert.deepEqual(runForSpace(store, "space-10"), legacyRun);
      assert.equal(listRuns(store).length, 1);

      // Idempotent on repeated calls
      migrateLegacy(store);
      assert.deepEqual(getRun(store, "run-legacy-1"), legacyRun);
      assert.equal(listRuns(store).length, 1);
    });

    test("migration: legacy + existing never overwrites an existing run with the same id", () => {
      const existingRun = {
        id: "run-conflict-1",
        spaceId: "space-existing",
        phase: "running",
        title: "original run",
      };
      const legacyRun = {
        id: "run-conflict-1",
        spaceId: "space-legacy",
        phase: "planning",
        title: "legacy run to be ignored",
      };

      const store = createMemoryStore({
        [RUNS_KEY]: { [existingRun.id]: existingRun },
        [ACTIVE_KEY]: { [existingRun.spaceId]: existingRun.id },
        [LEGACY_KEY]: legacyRun,
      });

      migrateLegacy(store);

      assert.equal(store.get(LEGACY_KEY), null);
      assert.deepEqual(getRun(store, "run-conflict-1"), existingRun);
      assert.equal(getRun(store, "run-conflict-1").title, "original run");
      assert.equal(runForSpace(store, "space-existing").title, "original run");
    });
  });

  describe("spaces and runs management", () => {
    test("two spaces stay independent", () => {
      const store = createMemoryStore();

      const runA = {
        id: "run-space-a",
        spaceId: "space-a",
        phase: "planning",
        leader: "claude",
      };
      const runB = {
        id: "run-space-b",
        spaceId: "space-b",
        phase: "running",
        leader: "gemini",
      };

      const resA = startRunInSpace(store, runA);
      const resB = startRunInSpace(store, runB);

      assert.equal(resA.ok, true);
      assert.equal(resB.ok, true);

      assert.deepEqual(runForSpace(store, "space-a"), runA);
      assert.deepEqual(runForSpace(store, "space-b"), runB);

      // Ending runA in space-a leaves space-b untouched
      endRun(store, runA.id, "integrated");
      assert.equal(runForSpace(store, "space-a").phase, "integrated");
      assert.equal(runForSpace(store, "space-b").phase, "running");
    });

    test("conflict without replace: returns conflict and writes nothing if phase is planning or running", () => {
      const store = createMemoryStore();

      const run1 = {
        id: "run-1",
        spaceId: "space-1",
        phase: "planning",
      };
      startRunInSpace(store, run1);

      const runConflict = {
        id: "run-2",
        spaceId: "space-1",
        phase: "planning",
      };

      // Conflict when existing run is planning
      const resConflict = startRunInSpace(store, runConflict);
      assert.equal(resConflict.ok, false);
      assert.deepEqual(resConflict.conflict, run1);
      assert.equal(getRun(store, "run-2"), null);
      assert.equal(runForSpace(store, "space-1").id, "run-1");

      // Update run1 to running; still conflicts
      putRun(store, { ...run1, phase: "running" });
      const resConflict2 = startRunInSpace(store, runConflict);
      assert.equal(resConflict2.ok, false);
      assert.equal(resConflict2.conflict.phase, "running");
      assert.equal(getRun(store, "run-2"), null);

      // If run1 is ended / integrated, starting without replace succeeds
      endRun(store, "run-1", "integrated");
      const resAllowed = startRunInSpace(store, runConflict);
      assert.equal(resAllowed.ok, true);
      assert.equal(runForSpace(store, "space-1").id, "run-2");
    });

    test("replace only touches its own space", () => {
      const store = createMemoryStore();

      const runSpace1 = {
        id: "run-s1-v1",
        spaceId: "space-1",
        phase: "running",
        title: "space 1 first",
      };
      const runSpace2 = {
        id: "run-s2",
        spaceId: "space-2",
        phase: "running",
        title: "space 2 untouched",
      };

      startRunInSpace(store, runSpace1);
      startRunInSpace(store, runSpace2);

      const runSpace1Replacement = {
        id: "run-s1-v2",
        spaceId: "space-1",
        phase: "planning",
        title: "space 1 replacement",
      };

      const replaceRes = startRunInSpace(store, runSpace1Replacement, { replace: true });
      assert.equal(replaceRes.ok, true);

      // Space 1 now points to the new run
      assert.equal(runForSpace(store, "space-1").id, "run-s1-v2");
      assert.equal(runForSpace(store, "space-1").title, "space 1 replacement");

      // Space 2 remains completely unchanged
      assert.equal(runForSpace(store, "space-2").id, "run-s2");
      assert.equal(runForSpace(store, "space-2").title, "space 2 untouched");
      assert.equal(runForSpace(store, "space-2").phase, "running");
    });

    test("putRun, getRun, listRuns, and endRun", () => {
      const store = createMemoryStore();

      assert.equal(getRun(store, "non-existent"), null);
      assert.deepEqual(listRuns(store), []);

      const run = { id: "r1", phase: "planning", title: "Test" };
      putRun(store, run);

      assert.deepEqual(getRun(store, "r1"), run);
      assert.deepEqual(listRuns(store), [run]);

      const ended = endRun(store, "r1", "integrated");
      assert.equal(ended.phase, "integrated");
      assert.equal(typeof ended.endedAt, "number");
      assert.equal(getRun(store, "r1").phase, "integrated");

      assert.equal(endRun(store, "missing"), null);
    });
  });

  describe("pollableRuns", () => {
    test("pollable filter: returns only runs in planning or running phase", () => {
      const store = createMemoryStore();

      const r1 = { id: "r1", phase: "planning" };
      const r2 = { id: "r2", phase: "running" };
      const r3 = { id: "r3", phase: "integrated" };
      const r4 = { id: "r4", phase: "done" };
      const r5 = { id: "r5", phase: "cancelled" };

      putRun(store, r1);
      putRun(store, r2);
      putRun(store, r3);
      putRun(store, r4);
      putRun(store, r5);

      const pollable = pollableRuns(store);
      assert.equal(pollable.length, 2);
      const ids = pollable.map((r) => r.id).sort();
      assert.deepEqual(ids, ["r1", "r2"]);
    });
  });

  describe("resolveLeaderTerminal", () => {
    test("live address: prefers live leaderTerminal", () => {
      const run = {
        id: "run-1",
        spaceId: "space-1",
        leaderTerminal: "term-live-1",
        leaderTabName: "Leader Tab",
      };

      const context = {
        terminals: [
          { address: "term-live-1", state: "running" },
          { address: "term-other", state: "running" },
        ],
        spaces: [
          {
            id: "space-1",
            tabs: [{ id: "tab-1", name: "Leader Tab" }],
          },
        ],
        panes: [{ tab: "tab-1", terminal: "term-fallback" }],
      };

      const result = resolveLeaderTerminal(run, context);
      assert.equal(result, "term-live-1");
    });

    test("dead address with name fallback: falls back to tab name inside run.spaceId", () => {
      const run = {
        id: "run-2",
        spaceId: "space-1",
        leaderTerminal: "term-dead-1",
        leaderTabName: "Leader (claude)",
      };

      const context = {
        terminals: [
          { address: "term-dead-1", state: "dead" },
          { address: "term-other", state: "running" },
        ],
        spaces: [
          {
            id: "space-1",
            tabs: [{ id: "tab-leader-id", name: "Leader (claude)" }],
          },
        ],
        panes: [{ tab: "tab-leader-id", terminal: "term-pane-fallback" }],
      };

      const result = resolveLeaderTerminal(run, context);
      assert.equal(result, "term-pane-fallback");
    });

    test("dead address not in terminals falls back to tab name inside run.spaceId", () => {
      const run = {
        id: "run-3",
        spaceId: "space-1",
        leaderTerminal: "term-unknown",
        leaderTabName: "Leader (gemini)",
      };

      const context = {
        terminals: [{ address: "term-other", state: "running" }],
        spaces: [
          {
            id: "space-1",
            tabs: [{ id: "tab-gemini-id", name: "Leader (gemini)" }],
          },
        ],
        panes: [{ tab: "tab-gemini-id", terminal: "term-gemini-pane" }],
      };

      const result = resolveLeaderTerminal(run, context);
      assert.equal(result, "term-gemini-pane");
    });

    test("ambiguous name -> returns null if two tabs in run.spaceId have the same name", () => {
      const run = {
        id: "run-4",
        spaceId: "space-1",
        leaderTerminal: "term-dead",
        leaderTabName: "Leader (claude)",
      };

      const context = {
        terminals: [{ address: "term-dead", state: "finished" }],
        spaces: [
          {
            id: "space-1",
            tabs: [
              { id: "tab-1", name: "Leader (claude)" },
              { id: "tab-2", name: "Leader (claude)" },
            ],
          },
        ],
        panes: [
          { tab: "tab-1", terminal: "term-pane-1" },
          { tab: "tab-2", terminal: "term-pane-2" },
        ],
      };

      const result = resolveLeaderTerminal(run, context);
      assert.equal(result, null);
    });

    test("does not match tab names from other spaces", () => {
      const run = {
        id: "run-5",
        spaceId: "space-1",
        leaderTabName: "Leader",
      };

      const context = {
        terminals: [],
        spaces: [
          {
            id: "space-1",
            tabs: [{ id: "tab-other", name: "Worker" }],
          },
          {
            id: "space-2",
            tabs: [{ id: "tab-leader-s2", name: "Leader" }],
          },
        ],
        panes: [{ tab: "tab-leader-s2", terminal: "term-pane-s2" }],
      };

      const result = resolveLeaderTerminal(run, context);
      assert.equal(result, null);
    });

    test("handles function accessors for terminals, spaces, panes", () => {
      const run = {
        id: "run-fn",
        leaderTerminal: "term-live-fn",
      };

      const result = resolveLeaderTerminal(run, {
        terminals: () => [{ address: "term-live-fn", state: "running" }],
        spaces: () => [],
        panes: () => [],
      });
      assert.equal(result, "term-live-fn");
    });
  });

  describe("recordRead", () => {
    test("returns new run carrying lastRead info without mutating original", () => {
      const originalRun = {
        id: "run-read-1",
        phase: "planning",
      };

      const timestamp = 1700000000000;
      const updated = recordRead(originalRun, {
        at: timestamp,
        lines: 300,
        markerStatus: "ok",
      });

      assert.notEqual(updated, originalRun);
      assert.equal(originalRun.lastRead, undefined);
      assert.deepEqual(updated.lastRead, {
        at: timestamp,
        lines: 300,
        markerStatus: "ok",
      });
      assert.equal(updated.id, "run-read-1");
      assert.equal(updated.phase, "planning");
    });

    test("recordRead with null run returns null", () => {
      assert.equal(recordRead(null), null);
    });
  });

  describe("adoptLeaderRun", () => {
    test("adopt shape: creates a run bound to an existing terminal with adopt: true", () => {
      const adopted = adoptLeaderRun({
        terminal: "term-adopt-123",
        spaceId: "space-adopt",
        repo: "/path/to/my-repo",
        repoName: "my-repo",
        leaderKey: "claude",
        workers: ["gemini", "codex"],
        isolation: "worktrees",
        token: "token-adopt-xyz",
      });

      assert.equal(adopted.adopt, true);
      assert.equal(adopted.id, "token-adopt-xyz");
      assert.equal(adopted.marker, "STAMPEDE_PLAN_token-adopt-xyz:");
      assert.equal(adopted.leaderTerminal, "term-adopt-123");
      assert.equal(adopted.spaceId, "space-adopt");
      assert.equal(adopted.repo, "/path/to/my-repo");
      assert.equal(adopted.repoName, "my-repo");
      assert.equal(adopted.leader, "claude");
      assert.deepEqual(adopted.workers, ["gemini", "codex"]);
      assert.equal(adopted.isolation, "worktrees");
      assert.equal(adopted.phase, "planning");
      assert.equal(adopted.dispatched, false);
      assert.deepEqual(adopted.dispatchedPlanIds, []);
      assert.equal(adopted.lastPlanSignature, null);
      assert.equal(adopted.round, 0);
      assert.deepEqual(adopted.tasks, []);
      assert.deepEqual(adopted.history, []);
      assert.equal(typeof adopted.startedAt, "number");
    });

    test("adoptLeaderRun generates defaults when optional fields are omitted", () => {
      const adopted = adoptLeaderRun({
        terminal: "term-solo",
      });

      assert.equal(adopted.adopt, true);
      assert.equal(adopted.leaderTerminal, "term-solo");
      assert.ok(typeof adopted.id === "string" && adopted.id.length > 0);
      assert.ok(adopted.marker.startsWith("STAMPEDE_PLAN_"));
      assert.equal(adopted.isolation, "worktrees");
      assert.equal(adopted.spaceId, null);
      assert.deepEqual(adopted.workers, []);
      assert.equal(adopted.phase, "planning");
    });
  });

  describe("runtime environment purity", () => {
    test("runs.js has no node built-in or external module imports", () => {
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const runsSource = fs.readFileSync(path.join(currentDir, "runs.js"), "utf8");

      // Verify no import statements exist in runs.js
      const importMatches = runsSource.match(/^\s*import\s+.*/gm) || [];
      assert.deepEqual(
        importMatches,
        [],
        "lib/runs.js must not contain any import statements (runtime cannot resolve node:* or packages)"
      );

      // Verify no require() calls exist
      const requireMatches = runsSource.match(/\brequire\s*\(/g) || [];
      assert.deepEqual(
        requireMatches,
        [],
        "lib/runs.js must not contain require() calls"
      );
    });
  });
});
