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
import { reconcile } from "./recovery.js";
import type { HerdrAdapter } from "./adapters/herdr.js";
import type { GitAdapter } from "./adapters/git.js";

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

function planFrom(store: Store, payload: Record<string, unknown>): void {
  const check = validateLeaderPlan({ approvedByUser: true, ...payload }, "codex");
  assert.ok(check.ok, check.ok ? "" : check.error);
  planTasks(store, check.plan.tasks, "codex");
}

function finish(store: Store, id: string, to: "verified" | "failed" = "verified"): void {
  const cur = store.getTask(id)!.state;
  if (cur === "leased") store.updateState(id, "running");
  if (to === "failed") return store.updateState(id, "failed");
  store.updateState(id, "reported");
  store.updateState(id, "verified");
}

const portTask = (id: string) => ({
  id,
  title: `${id} on {{resource:port}}`,
  request: `serve on {{resource:port}}`,
  write_scope: [`src/${id}/**`],
  needs: ["port"],
});

test("scheduler: oversubscribed range assigns free values at launch; the extra task waits, then gets the first freed value", () => {
  const store = new Store(":memory:");
  planFrom(store, { resources: { port: "3001-3002" }, tasks: [portTask("a"), portTask("b"), portTask("c")] });
  // Placeholders stay unresolved until launch
  assert.equal(store.getTask("a")!.contract.objective, "serve on {{resource:port}}");

  const b1 = scheduleReady(store, { maxConcurrency: 3 });
  assert.deepEqual(b1.map((s) => s.taskId), ["a", "b"]);
  assert.deepEqual(store.getTask("a")!.assigned_resources, { port: "3001" });
  assert.deepEqual(store.getTask("b")!.resource_locks, ["port-3002"]);
  assert.equal(b1[0]!.contract.title, "a on 3001");
  assert.match(b1[0]!.contract.objective, /^serve on 3001\n\nResources for this run[^\n]*: port=3001\n/);
  assert.match(b1[0]!.contract.objective, / port-3001 -- <command>/);
  assert.match(b1[1]!.contract.objective, /^serve on 3002\n/);

  // c waits (still ready, not failed) while both values are held, even with a free slot
  assert.deepEqual(scheduleReady(store, { maxConcurrency: 3 }), []);
  assert.equal(store.getTask("c")!.state, "ready");
  assert.equal(store.getTask("c")!.assigned_resources, undefined);

  // b (3002) finishes first, even by failing: its value is released and c gets 3002
  finish(store, "b", "failed");
  assert.equal(store.getTask("b")!.resource_locks, undefined);
  const b2 = scheduleReady(store, { maxConcurrency: 3 });
  assert.deepEqual(b2.map((s) => s.taskId), ["c"]);
  assert.deepEqual(store.getTask("c")!.assigned_resources, { port: "3002" });
  assert.match(b2[0]!.contract.objective, /^serve on 3002\n/);
  store.close();
});

test("scheduler: scalar needs serialize tasks; other resources and tasks are unaffected", () => {
  const store = new Store(":memory:");
  planFrom(store, {
    resources: { sim: "SIM-1", db: "SIM-1" },
    tasks: [
      { id: "s1", request: "boot {{resource:sim}}", write_scope: ["src/s1/**"], needs: ["sim"] },
      { id: "s2", request: "boot {{resource:sim}}", write_scope: ["src/s2/**"], needs: ["sim"] },
      // Same raw value, different resource: holds are tracked by lock name, so no collision
      { id: "d1", request: "use {{resource:db}}", write_scope: ["src/d1/**"], needs: ["db"] },
      { id: "plain", request: "no resources", write_scope: ["src/plain/**"] },
    ],
  });
  const b1 = scheduleReady(store, { maxConcurrency: 4 });
  assert.deepEqual(b1.map((s) => s.taskId), ["s1", "d1", "plain"]);
  assert.deepEqual(store.getTask("s1")!.resource_locks, ["sim-SIM-1"]);
  assert.deepEqual(store.getTask("d1")!.resource_locks, ["db-SIM-1"]);
  assert.equal(store.getTask("s2")!.state, "ready");

  finish(store, "s1");
  assert.deepEqual(scheduleReady(store, { maxConcurrency: 4 }).map((s) => s.taskId), ["s2"]);
  store.close();
});

test("scheduler: a task with several needs reserves nothing unless every need is free", () => {
  const store = new Store(":memory:");
  planFrom(store, {
    resources: { port: "3001-3001", sim: "SIM-1" },
    tasks: [
      { id: "p", request: "serve {{resource:port}}", write_scope: ["src/p/**"], needs: ["port"] },
      { id: "both", request: "serve {{resource:port}} on {{resource:sim}}", write_scope: ["src/both/**"], needs: ["sim", "port"] },
      { id: "s", request: "boot {{resource:sim}}", write_scope: ["src/s/**"], needs: ["sim"] },
    ],
  });
  // "both" cannot get port, so it must not reserve sim either: "s" runs
  assert.deepEqual(scheduleReady(store, { maxConcurrency: 3 }).map((x) => x.taskId), ["p", "s"]);
  assert.equal(store.getTask("both")!.assigned_resources, undefined);
  finish(store, "p");
  finish(store, "s");
  const b = scheduleReady(store, { maxConcurrency: 3 });
  assert.deepEqual(b.map((x) => x.taskId), ["both"]);
  assert.deepEqual(store.getTask("both")!.resource_locks, ["sim-SIM-1", "port-3001"]);
  assert.match(b[0]!.contract.objective, /^serve 3001 on SIM-1\n/);
  store.close();
});

test("scheduler: plans without needs are unchanged (resolved at validation, no assignment)", () => {
  const store = new Store(":memory:");
  planFrom(store, {
    resources: { sim: "SIM-1" },
    tasks: [
      { id: "a", request: "boot {{resource:sim}}", write_scope: ["src/a/**"] },
      { id: "b", request: "boot {{resource:sim}}", write_scope: ["src/b/**"] },
    ],
  });
  assert.match(store.getTask("a")!.contract.objective, /^boot SIM-1\n\nResources for this run/);
  assert.equal(store.getTask("a")!.contract.needs, undefined);
  const b1 = scheduleReady(store, { maxConcurrency: 2 });
  assert.deepEqual(b1.map((s) => s.taskId), ["a", "b"]);
  assert.equal(store.getTask("a")!.assigned_resources, undefined);
  assert.equal(b1[0]!.contract.objective, store.getTask("a")!.contract.objective);
  store.close();
});

test("scheduler: assignments persist across a store reopen and survive reconcile of a live worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stampede-needs-"));
  try {
    const dbPath = join(dir, "state.db");
    const s1 = new Store(dbPath);
    planFrom(s1, { resources: { port: "3001-3002" }, tasks: [portTask("a"), portTask("b")] });
    assert.deepEqual(scheduleReady(s1, { maxConcurrency: 1 }).map((s) => s.taskId), ["a"]);
    s1.updateState("a", "running");
    s1.close();

    // Coordinator restarts and reconciles: a's worker is still working, so a keeps 3001
    const s2 = new Store(dbPath);
    const agentStatus = new Map<string, string>([[s2.getTask("a")!.worker_id!, "working"]]);
    const herdr = { getAgent: async (name: string) => ({ status: agentStatus.get(name) ?? "done" }) } as unknown as HerdrAdapter;
    const git = {} as GitAdapter;
    const r1 = await reconcile({ store: s2, herdr, git }, { repo: dir });
    assert.equal(r1.tasks.find((e) => e.taskId === "a")!.action, "still_active");
    assert.deepEqual(s2.getTask("a")!.assigned_resources, { port: "3001" });
    assert.deepEqual(s2.getTask("a")!.resource_locks, ["port-3001"]);
    const b = scheduleReady(s2, { maxConcurrency: 2 });
    assert.deepEqual(b.map((s) => s.taskId), ["b"]);
    assert.deepEqual(s2.getTask("b")!.assigned_resources, { port: "3002" });

    // a's worker dies: reconcile fences it and requeues a, releasing 3001
    agentStatus.set(s2.getTask("a")!.worker_id!, "done");
    agentStatus.set(s2.getTask("b")!.worker_id!, "working");
    await reconcile({ store: s2, herdr, git }, { repo: dir, maxAttempts: 3 });
    assert.equal(s2.getTask("a")!.state, "ready");
    assert.equal(s2.getTask("a")!.resource_locks, undefined);
    assert.deepEqual(s2.getTask("b")!.resource_locks, ["port-3002"]);
    assert.deepEqual(scheduleReady(s2, { maxConcurrency: 2 }).map((s) => s.taskId), ["a"]);
    assert.deepEqual(s2.getTask("a")!.assigned_resources, { port: "3001" });
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
