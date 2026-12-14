import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./storage/store.js";
import type { TaskContract } from "./storage/contract.js";
import { scheduleReady } from "./scheduler.js";
import { planTasks } from "./coordinator.js";
import { validateLeaderPlan } from "./console.js";

function makeTask(id: string, dependsOn: string[] = [], harness = "codex"): TaskContract {
  return {
    id,
    title: `Task ${id}`,
    objective: `Objective for ${id}`,
    depends_on: dependsOn,
    write_scope: [`src/${id}/**`],
    read_scope: [],
    acceptance_criteria: ["pass"],
    validation_commands: [],
    preferred_harness: harness,
    required_skills: [],
    risk: "low",
  };
}

test("scheduler: respects default concurrency cap (2) and custom cap", () => {
  const store = new Store(":memory:");
  for (const id of ["t1", "t2", "t3"]) {
    store.insertTask(makeTask(id), "ready");
  }

  // Default cap is 2: leases t1 and t2, leaves t3 in ready
  const batch1 = scheduleReady(store);
  assert.deepEqual(batch1.map((s) => s.taskId), ["t1", "t2"]);
  assert.equal(store.getTask("t1")!.state, "leased");
  assert.equal(store.getTask("t2")!.state, "leased");
  assert.equal(store.getTask("t3")!.state, "ready");

  // While t1 and t2 are still active (leased/running), another schedule call returns []
  store.updateState("t1", "running");
  assert.deepEqual(scheduleReady(store), []);

  // Once t1 finishes (reported -> verified), 1 slot frees up and t3 is leased
  store.updateState("t1", "reported");
  assert.deepEqual(scheduleReady(store), []); // reported still counts as active before verification completes
  store.updateState("t1", "verified");

  const batch2 = scheduleReady(store);
  assert.deepEqual(batch2.map((s) => s.taskId), ["t3"]);
  assert.equal(store.getTask("t3")!.state, "leased");
  store.close();
});

test("scheduler: only leases tasks whose dependencies are verified", () => {
  const store = new Store(":memory:");
  store.insertTask(makeTask("a", [], "claude"), "ready");
  store.insertTask(makeTask("b", ["a"], "codex"), "ready");

  const first = scheduleReady(store, { maxConcurrency: 2 });
  assert.deepEqual(first.map((s) => s.taskId), ["a"]);
  assert.equal(store.getTask("b")!.state, "ready");

  // Complete 'a' -> 'verified'
  store.updateState("a", "running");
  store.updateState("a", "reported");
  store.updateState("a", "verified");

  const second = scheduleReady(store, { maxConcurrency: 2 });
  assert.deepEqual(second.map((s) => s.taskId), ["b"]);
  assert.equal(second[0]!.harness, "codex");
  store.close();
});

test("scheduler: filters by availableHarnesses, fallbackHarness, and harnessCaps", () => {
  const store = new Store(":memory:");
  store.insertTask(makeTask("t1", [], "claude"), "ready");
  store.insertTask(makeTask("t2", [], "codex"), "ready");
  store.insertTask(makeTask("t3", [], "claude"), "ready");

  // Only claude is available, max 1 claude at a time, no fallback
  const b1 = scheduleReady(store, {
    maxConcurrency: 3,
    availableHarnesses: ["claude"],
    harnessCaps: { claude: 1 },
  });
  assert.deepEqual(b1.map((s) => s.taskId), ["t1"]);

  // With fallbackHarness: "claude" and higher cap, t2 (preferred codex) can fall back to claude
  const b2 = scheduleReady(store, {
    maxConcurrency: 3,
    availableHarnesses: ["claude"],
    fallbackHarness: "claude",
    harnessCaps: { claude: 3 },
  });
  assert.deepEqual(b2.map((s) => s.taskId), ["t2", "t3"]);
  assert.equal(b2[0]!.harness, "claude");
  store.close();
});

test("scheduler: atomic lease exclusivity across two connections to the same SQLite DB", () => {
  const dir = mkdtempSync(join(tmpdir(), "stampede-sched-"));
  try {
    const dbPath = join(dir, "state.db");
    const s1 = new Store(dbPath);
    const s2 = new Store(dbPath);
    s1.insertTask(makeTask("t1"), "ready");
    s1.insertTask(makeTask("t2"), "ready");

    // Simulate race: if s2 claims t1 inside s1's scheduling window or consecutively, no task is leased twice
    const origList = s1.listTasks.bind(s1);
    let raced = false;
    s1.listTasks = (state) => {
      const list = origList(state);
      if (!raced) {
        raced = true;
        // Rival scheduler s2 claims t1 after s1 computed ready set but before s1 calls claimLease
        scheduleReady(s2, { maxConcurrency: 1 });
      }
      return list;
    };

    const leasedByS1 = scheduleReady(s1, { maxConcurrency: 2 });
    // s2 already took t1, so s1 must skip t1 (claimLease returns false) and only claim t2
    assert.deepEqual(leasedByS1.map((s) => s.taskId), ["t2"]);
    assert.notEqual(s1.getTask("t1")!.lease_token, leasedByS1[0]!.leaseToken);
    s1.close();
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler: never runs two tasks that hold the same resource lock; a blocked task waits, then starts", () => {
  const store = new Store(":memory:");
  store.insertTask({ ...makeTask("s1"), resource_locks: ["simulator-ABC"] }, "ready");
  store.insertTask({ ...makeTask("s2"), resource_locks: ["simulator-ABC"] }, "ready");
  store.insertTask({ ...makeTask("p1"), resource_locks: ["port-3001"] }, "ready");
  store.insertTask(makeTask("plain"), "ready");

  // s2 shares s1's lock, so it is skipped (not failed) while p1 takes the second slot
  const b1 = scheduleReady(store, { maxConcurrency: 3 });
  assert.deepEqual(b1.map((s) => s.taskId), ["s1", "p1", "plain"]);
  assert.equal(store.getTask("s2")!.state, "ready");

  // While s1 is active (even with free slots), s2 keeps waiting
  store.updateState("s1", "running");
  store.updateState("p1", "running");
  store.updateState("p1", "reported");
  store.updateState("p1", "verified");
  assert.deepEqual(scheduleReady(store, { maxConcurrency: 3 }), []);
  assert.equal(store.getTask("s2")!.state, "ready");

  // Holder finishes (even as failed) -> waiter starts
  store.updateState("s1", "failed");
  const b2 = scheduleReady(store, { maxConcurrency: 3 });
  assert.deepEqual(b2.map((s) => s.taskId), ["s2"]);
  store.close();
});

test("scheduler: tasks without resource locks behave as before", () => {
  const store = new Store(":memory:");
  for (const id of ["a", "b"]) store.insertTask(makeTask(id), "ready");
  assert.deepEqual(scheduleReady(store, { maxConcurrency: 2 }).map((s) => s.taskId), ["a", "b"]);
  assert.equal(store.getTask("a")!.contract.resource_locks, undefined);
  store.close();
});

test("scheduler: range resources from a validated plan give distinct values that run in parallel", () => {
  const check = validateLeaderPlan(
    {
      approvedByUser: true,
      resources: { port: "3001-3002", sim: "SIM-1" },
      tasks: [
        { id: "a", request: "serve on {{resource:port}}", write_scope: ["src/a/**"], needs: ["port"] },
        { id: "b", request: "serve on {{resource:port}}", write_scope: ["src/b/**"], needs: ["port"] },
        { id: "c", request: "serve on {{resource:port}}", write_scope: ["src/c/**"], needs: ["port", "sim"] },
        { id: "d", request: "boot {{resource:sim}}", write_scope: ["src/d/**"], needs: ["sim"] },
      ],
    },
    "codex",
  );
  assert.ok(check.ok, check.ok ? "" : check.error);
  const store = new Store(":memory:");
  planTasks(store, check.plan.tasks, "codex");
  assert.deepEqual(store.getTask("a")!.contract.resource_locks, ["port-3001"]);
  assert.deepEqual(store.getTask("b")!.contract.resource_locks, ["port-3002"]);
  assert.deepEqual(store.getTask("c")!.contract.resource_locks, ["port-3001", "sim-SIM-1"]);

  // a and b get different ports and run together; c (port 3001 again) waits for a; d waits for nobody yet
  const b1 = scheduleReady(store, { maxConcurrency: 4 });
  assert.deepEqual(b1.map((s) => s.taskId), ["a", "b", "d"]);
  store.updateState("a", "running");
  store.updateState("a", "reported");
  store.updateState("a", "verified");
  // c still blocked by d holding sim
  assert.deepEqual(scheduleReady(store, { maxConcurrency: 4 }), []);
  store.updateState("d", "running");
  store.updateState("d", "reported");
  store.updateState("d", "verified");
  assert.deepEqual(scheduleReady(store, { maxConcurrency: 4 }).map((s) => s.taskId), ["c"]);
  store.close();
});
