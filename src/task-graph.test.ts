import { test } from "node:test";
import assert from "node:assert/strict";
import { validateDag, topologicalOrder, computeReadySet, unsatisfiedDeps } from "./task-graph.js";
import type { TaskContract } from "./storage/contract.js";
import { Store } from "./storage/store.js";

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

test("validateDag: accepts valid diamond and linear DAGs", () => {
  const dag = [
    makeTask("t1"),
    makeTask("t2", ["t1"]),
    makeTask("t3", ["t1"]),
    makeTask("t4", ["t2", "t3"]),
  ];
  assert.deepEqual(validateDag(dag), []);
  const ordered = topologicalOrder(dag).map((c) => c.id);
  assert.equal(ordered[0], "t1");
  assert.equal(ordered[3], "t4");
});

test("validateDag: rejects empty graph, duplicate IDs, and collisions with existingIds", () => {
  assert.match(validateDag([]).join("; "), /at least one/);
  const dup = [makeTask("t1"), makeTask("t1")];
  assert.match(validateDag(dup).join("; "), /duplicate id/);

  const existing = new Set(["t1"]);
  assert.match(validateDag([makeTask("t1")], existing).join("; "), /duplicate id/);
  assert.deepEqual(validateDag([makeTask("t2", ["t1"])], existing), []);
});

test("validateDag: rejects missing dependencies", () => {
  const errs = validateDag([makeTask("t1", ["nonexistent"])]);
  assert.ok(errs.some((e) => e.includes("missing dependency 'nonexistent'")));
});

test("validateDag: rejects self-dependencies and multi-node cycles", () => {
  const selfErrs = validateDag([makeTask("t1", ["t1"])]);
  assert.ok(selfErrs.some((e) => /cycle|depends on itself/i.test(e)));

  const twoCycle = [makeTask("a", ["b"]), makeTask("b", ["a"])];
  const twoErrs = validateDag(twoCycle);
  assert.ok(twoErrs.some((e) => /cycle/i.test(e)));

  const threeCycle = [makeTask("a", ["b"]), makeTask("b", ["c"]), makeTask("c", ["a"])];
  const threeErrs = validateDag(threeCycle);
  assert.ok(threeErrs.some((e) => /cycle/i.test(e)));
  assert.throws(() => topologicalOrder(threeCycle), /invalid task graph/);
});

test("computeReadySet: returns only ready tasks whose dependencies are all verified", () => {
  const store = new Store(":memory:");
  for (const c of [
    makeTask("t1"),
    makeTask("t2"),
    makeTask("t3", ["t1", "t2"]),
  ]) {
    store.insertTask(c, "ready");
  }

  // Initially t1 and t2 have no dependencies; t3 waits on t1 and t2
  let ready = computeReadySet(store.listTasks()).map((r) => r.contract.id);
  assert.deepEqual(ready, ["t1", "t2"]);

  // Move t1 -> leased -> running -> reported -> verified; t3 still waits on t2
  for (const st of ["leased", "running", "reported", "verified"] as const) {
    store.updateState("t1", st);
  }
  ready = computeReadySet(store.listTasks()).map((r) => r.contract.id);
  assert.deepEqual(ready, ["t2"]);

  // Verify t2 as well; now t3 becomes eligible in computeReadySet
  for (const st of ["leased", "running", "reported", "verified"] as const) {
    store.updateState("t2", st);
  }
  const records = store.listTasks();
  const byId = new Map(records.map((r) => [r.contract.id, r]));
  assert.deepEqual(unsatisfiedDeps(byId.get("t3")!.contract, byId), []);
  ready = computeReadySet(records).map((r) => r.contract.id);
  assert.deepEqual(ready, ["t3"]);
  store.close();
});
