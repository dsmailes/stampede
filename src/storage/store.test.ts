import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, defaultDbPath, canTransition } from "./store.js";
import type { TaskContract } from "./contract.js";

const contract = (id = "t1"): TaskContract => ({
  id, title: "T", objective: "o", depends_on: ["x"], write_scope: ["src/**"], read_scope: [],
  acceptance_criteria: ["a"], validation_commands: ["npm test"], preferred_harness: "claude",
  required_skills: ["s"], risk: "medium",
});
const lease = (w: string) => ({ workerId: w, worktreePath: "/wt", branch: "b", leaseToken: `tok-${w}` });

test("defaultDbPath uses HERDR_PLUGIN_STATE_DIR with fallback", () => {
  assert.equal(defaultDbPath({ HERDR_PLUGIN_STATE_DIR: "/s" }), join("/s", "state.db"));
  assert.match(defaultDbPath({ NODE_ENV: "test" }), /\.stampede-state/);
  assert.match(defaultDbPath({ STAMPEDE_ALLOW_LOCAL_STATE: "1" }), /\.stampede-state/);
  assert.throws(() => defaultDbPath({}), /HERDR_PLUGIN_STATE_DIR/);
  assert.throws(() => defaultDbPath({ NODE_ENV: "production" }), /HERDR_PLUGIN_STATE_DIR/);
});

test("insertTask validates contract and restricts initial state", () => {
  const s = new Store(":memory:");
  assert.throws(() => s.insertTask({ ...contract(), write_scope: ["**"] }), /invalid contract/);
  assert.throws(() => s.insertTask(contract(), "running"), /invalid initial state/);
  assert.throws(() => s.insertTask(contract(), "leased"), /invalid initial state/);
  s.insertTask(contract("ok"), "ready");
  s.close();
});

test("task persists across close/reopen in a temp state dir", () => {
  const dir = mkdtempSync(join(tmpdir(), "stampede-"));
  try {
    const path = defaultDbPath({ HERDR_PLUGIN_STATE_DIR: join(dir, "nested") });
    const s1 = new Store(path);
    s1.insertTask(contract());
    s1.updateState("t1", "ready");
    assert.ok(s1.claimLease("t1", lease("w1")));
    s1.close();
    assert.ok(existsSync(path));
    const s2 = new Store(path);
    const r = s2.getTask("t1")!;
    assert.deepEqual(r.contract, contract());
    assert.equal(r.state, "leased");
    assert.equal(r.worker_id, "w1");
    assert.equal(r.lease_token, "tok-w1");
    assert.equal(r.attempt, 1);
    assert.equal(s2.listTasks().length, 1);
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legal and illegal transitions", () => {
  const s = new Store(":memory:");
  s.insertTask(contract());
  assert.throws(() => s.updateState("t1", "running"), /illegal transition/);
  for (const to of ["ready", "leased", "running", "reported", "verified"] as const) s.updateState("t1", to);
  assert.equal(s.getTask("t1")!.state, "verified");
  assert.throws(() => s.updateState("t1", "ready"), /illegal transition/);
  assert.throws(() => s.updateState("nope", "ready"), /unknown task/);
  assert.ok(canTransition("proposed", "blocked") && !canTransition("verified", "failed"));
  s.close();
});

test("releasing a lease back to ready clears lease fields", () => {
  const s = new Store(":memory:");
  s.insertTask(contract(), "ready");
  assert.ok(s.claimLease("t1", lease("w1")));
  s.updateState("t1", "ready");
  const r = s.getTask("t1")!;
  assert.equal(r.lease_token, null);
  assert.equal(r.worker_id, null);
  assert.ok(s.claimLease("t1", lease("w2")));
  assert.equal(s.getTask("t1")!.attempt, 2);
  s.close();
});

test("lease claim is exclusive", () => {
  const s = new Store(":memory:");
  s.insertTask(contract(), "ready");
  assert.equal(s.claimLease("t1", lease("w1")), true);
  assert.equal(s.claimLease("t1", lease("w2")), false);
  assert.equal(s.getTask("t1")!.worker_id, "w1");
  s.insertTask(contract("t2")); // proposed, not claimable
  assert.equal(s.claimLease("t2", lease("w1")), false);
  s.close();
});

test("exclusive across two connections to the same file", () => {
  const dir = mkdtempSync(join(tmpdir(), "stampede-"));
  try {
    const path = join(dir, "state.db");
    const a = new Store(path), b = new Store(path);
    a.insertTask(contract(), "ready");
    const wins = [a.claimLease("t1", lease("a")), b.claimLease("t1", lease("b"))].filter(Boolean);
    assert.equal(wins.length, 1);
    a.close(); b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
