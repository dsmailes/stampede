import test from "node:test";
import assert from "node:assert/strict";
import { leaderReadiness, workerRoundOutcome } from "./worker-completion.js";

test("returns null for empty, missing, or non-array inputs", () => {
  assert.equal(workerRoundOutcome([]), null);
  assert.equal(workerRoundOutcome(null), null);
  assert.equal(workerRoundOutcome(undefined), null);
});

test("returns null when any worker is working, blocked, or unknown", () => {
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "working" },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "blocked" },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "unknown" },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "gone" },
      { id: "task-b", status: "working", settledTurn: true },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "launch-error" },
      { id: "task-b", status: "blocked", settledTurn: true },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "unknown", settledTurn: true },
    ]),
    null,
  );
});

test("returns null when any worker is idle without settledTurn=true", () => {
  assert.equal(workerRoundOutcome([{ id: "task-a", status: "idle" }]), null);
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "idle" },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "idle", settledTurn: false },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "idle", settledTurn: undefined },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "idle", settledTurn: null },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "idle", settledTurn: 1 },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "task-a", status: "done" },
      { id: "task-b", status: "idle", settledTurn: "true" },
    ]),
    null,
  );
});

test("places done and idle with settledTurn=true in finished in input order", () => {
  assert.deepEqual(
    workerRoundOutcome([
      { id: "task-1", status: "done" },
      { id: "task-2", status: "idle", settledTurn: true },
      { id: "task-3", status: "done", settledTurn: false },
    ]),
    {
      finished: ["task-1", "task-2", "task-3"],
      stopped: [],
    },
  );
});

test("places gone and launch-error in stopped in input order and never in finished", () => {
  assert.deepEqual(
    workerRoundOutcome([
      { id: "task-gone", status: "gone" },
      { id: "task-err", status: "launch-error" },
      { id: "task-gone-settled", status: "gone", settledTurn: true },
      { id: "task-err-settled", status: "launch-error", settledTurn: true },
    ]),
    {
      finished: [],
      stopped: ["task-gone", "task-err", "task-gone-settled", "task-err-settled"],
    },
  );
});

test("handles mixed finished and stopped outcomes preserving input order within each list", () => {
  assert.deepEqual(
    workerRoundOutcome([
      { id: "alpha", status: "done" },
      { id: "beta", status: "gone" },
      { id: "gamma", status: "idle", settledTurn: true },
      { id: "delta", status: "launch-error" },
      { id: "epsilon", status: "done" },
      { id: "zeta", status: "gone" },
    ]),
    {
      finished: ["alpha", "gamma", "epsilon"],
      stopped: ["beta", "delta", "zeta"],
    },
  );
});

test("blocks mixed round if even one worker is still active or unsettled", () => {
  assert.equal(
    workerRoundOutcome([
      { id: "alpha", status: "done" },
      { id: "beta", status: "gone" },
      { id: "gamma", status: "idle", settledTurn: true },
      { id: "delta", status: "launch-error" },
      { id: "epsilon", status: "idle" },
    ]),
    null,
  );
  assert.equal(
    workerRoundOutcome([
      { id: "alpha", status: "done" },
      { id: "beta", status: "gone" },
      { id: "gamma", status: "working" },
    ]),
    null,
  );
});


test("automated delivery requires the core to report idle", () => {
  const facts = (status) => new Map([["t1", { state: "live", status }]]);
  assert.equal(leaderReadiness(facts("idle"), "t1").ready, true);
  for (const status of ["done", "working", "blocked"]) {
    assert.equal(leaderReadiness(facts(status), "t1").ready, false);
  }
});
