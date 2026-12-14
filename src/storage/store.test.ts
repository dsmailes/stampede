import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, defaultDbPath, canTransition, SCHEMA_VERSION } from "./store.js";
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

test("v2 database migrates task rows to the current schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "stampede-v2-"));
  const path = join(dir, "state.db");
  try {
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY,title TEXT NOT NULL,objective TEXT NOT NULL,depends_on TEXT NOT NULL,
      write_scope TEXT NOT NULL,read_scope TEXT NOT NULL,acceptance_criteria TEXT NOT NULL,
      validation_commands TEXT NOT NULL,preferred_harness TEXT NOT NULL,required_skills TEXT NOT NULL,
      risk TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'proposed' CHECK(state IN ('proposed','ready','leased','running','reported','verified','integrated','failed','blocked','cancelled')),
      worker_id TEXT,worktree_path TEXT,branch TEXT,lease_token TEXT,attempt INTEGER NOT NULL DEFAULT 0,
      lease_expires_at INTEGER,workspace_id TEXT,report TEXT,verified_commit TEXT,integrated_commit TEXT,integration_branch TEXT
    );
    CREATE TABLE task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL, ts INTEGER NOT NULL, detail TEXT);
    CREATE INDEX task_events_task ON task_events (task_id, id);
    CREATE TABLE coordinator_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL);
    CREATE TABLE harness_state (harness TEXT PRIMARY KEY,cooldown_until INTEGER,consecutive_rate_limits INTEGER NOT NULL DEFAULT 0,success_count INTEGER NOT NULL DEFAULT 0,failure_count INTEGER NOT NULL DEFAULT 0,last_reason TEXT,updated_at INTEGER NOT NULL);
    INSERT INTO tasks (id,title,objective,depends_on,write_scope,read_scope,acceptance_criteria,validation_commands,preferred_harness,required_skills,risk,state)
    VALUES ('old','Old','keep me','[]','["src/**"]','[]','["a"]','[]','claude','[]','low','ready');
    PRAGMA user_version = 2;`);
    db.close();
    const store = new Store(path);
    const rec = store.getTask("old")!;
    assert.equal(rec.contract.objective, "keep me");
    assert.equal(rec.state, "ready");
    const cols = store["db"].prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
    assert.ok(["model", "effort", "fallback_harnesses", "needs", "resources", "assigned_resources", "resource_locks"].every((name) => cols.some((c) => c.name === name)));
    assert.equal((store["db"].prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("task model fields round trip", () => {
  const store = new Store(":memory:");
  store.insertTask({ ...contract(), model: "gpt-5", effort: "high", fallback_harnesses: ["agy", "claude"], needs: ["port"], resources: { port: "3001-3002" } });
  assert.deepEqual(store.getTask("t1")!.contract, { ...contract(), model: "gpt-5", effort: "high", fallback_harnesses: ["agy", "claude"], needs: ["port"], resources: { port: "3001-3002" } });
  store.close();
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
