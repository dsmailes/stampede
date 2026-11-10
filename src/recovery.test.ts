import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, SCHEMA_VERSION } from "./storage/store.js";
import { planTasks, runTasks } from "./coordinator.js";
import { integrateTasks } from "./integration.js";
import {
  reconcile,
  pauseCoordinator,
  resumeCoordinator,
  stopCoordinator,
} from "./recovery.js";
import { scheduleReady } from "./scheduler.js";
import { createGitAdapter } from "./adapters/git.js";
import type { HerdrAdapter } from "./adapters/herdr.js";

function createGitFixture() {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-p4-"));
  const repoDir = join(tmp, "repo");
  const wtRoot = join(tmp, "worktrees");
  const stateDir = join(tmp, "state");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(wtRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, "state.db");

  const gitExec = (cwd: string, args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  gitExec(repoDir, ["init", "-b", "main"]);
  gitExec(repoDir, ["config", "user.email", "test@stampede.local"]);
  gitExec(repoDir, ["config", "user.name", "Stampede Recovery Test"]);
  writeFileSync(join(repoDir, "README.md"), "# Fixture\n");
  gitExec(repoDir, ["add", "README.md"]);
  gitExec(repoDir, ["commit", "-m", "initial commit"]);
  const baseSha = gitExec(repoDir, ["rev-parse", "HEAD"]);

  return { tmp, repoDir, wtRoot, dbPath, baseSha, gitExec };
}

test("P4 exit-gate 1 (coordinator crash recovery): state polling recovers completed worker commit without duplicate execution", async () => {
  const { tmp, repoDir, wtRoot, dbPath, baseSha, gitExec } = createGitFixture();
  try {
    const store1 = new Store(dbPath);
    planTasks(store1, [{ id: "t-recover", request: "Add feature", writeScope: ["src/feat/**"], harness: "claude" }], "claude");

    // Simulate worker leased + running + committed valid work on branch, then coordinator crashed before recording completion
    const wtPath = join(wtRoot, "t-recover");
    gitExec(repoDir, ["worktree", "add", "-b", "stampede/t-recover", wtPath, baseSha]);
    mkdirSync(join(wtPath, "src/feat"), { recursive: true });
    writeFileSync(join(wtPath, "src/feat/index.ts"), "export const feat = 42;\n");
    gitExec(wtPath, ["add", "."]);
    gitExec(wtPath, ["commit", "-m", "feat: implement feature"]);
    const committedSha = gitExec(wtPath, ["rev-parse", "HEAD"]);

    store1.claimLease("t-recover", {
      workerId: "w-crashed-coord",
      leaseToken: "tok-1",
      branch: "stampede/t-recover",
      leaseExpiresAt: Date.now() - 10_000,
    });
    store1.attachWorktree("t-recover", {
      worktreePath: wtPath,
      branch: "stampede/t-recover",
      workspaceId: "ws-1",
    });
    store1.updateState("t-recover", "running", "agent=w-crashed-coord");
    store1.close();

    // Coordinator restarts and runs reconcile()
    const store2 = new Store(dbPath);
    let agentSpawned = false;
    const herdr = {
      getAgent: async () => ({ name: "w-crashed-coord", status: "done", raw: {} }),
      startAgent: async () => {
        agentSpawned = true;
        throw new Error("should not spawn a duplicate worker");
      },
    } as unknown as HerdrAdapter;

    const recRes = await reconcile({ store: store2, herdr, git: createGitAdapter() }, { repo: repoDir });
    assert.equal(recRes.tasks.length, 1);
    assert.equal(recRes.tasks[0]!.action, "recovered_verified");
    assert.equal(recRes.tasks[0]!.newState, "verified");
    assert.equal(recRes.tasks[0]!.commit, committedSha);
    assert.equal(agentSpawned, false);

    const taskAfter = store2.getTask("t-recover")!;
    assert.equal(taskAfter.state, "verified");
    assert.equal(taskAfter.verified_commit, committedSha);
    assert.equal(taskAfter.attempt, 1);
    store2.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P4 exit-gate 2 (worker crash + timeout + fencing + retry + integration): preserves crashed attempt worktree and succeeds on attempt 2", async () => {
  const { tmp, repoDir, wtRoot, dbPath, baseSha, gitExec } = createGitFixture();
  try {
    const store = new Store(dbPath);
    planTasks(store, [{ id: "t-retry", request: "Add resilient service", writeScope: ["src/svc/**"], harness: "codex" }], "codex");

    // Simulate attempt 1 worker crashed mid-edit (uncommitted file left in wt1) and lease expired
    const wt1 = join(wtRoot, "t-retry-attempt1");
    gitExec(repoDir, ["worktree", "add", "-b", "stampede/t-retry", wt1, baseSha]);
    mkdirSync(join(wt1, "src/svc"), { recursive: true });
    writeFileSync(join(wt1, "src/svc/partial.ts"), "// uncommitted partial edit before worker crash\n");

    store.claimLease("t-retry", {
      workerId: "w-attempt-1",
      leaseToken: "tok-a1",
      branch: "stampede/t-retry",
      leaseExpiresAt: Date.now() - 5_000, // expired
    });
    store.attachWorktree("t-retry", { worktreePath: wt1, branch: "stampede/t-retry", workspaceId: "ws-a1" });
    store.updateState("t-retry", "running", "agent=w-attempt-1");

    const stoppedAgents: string[] = [];
    const herdr = {
      integrationStatus: async () => "",
      getAgent: async (name: string) => ({ name, status: "idle", raw: {} }),
      stopAgent: async (name: string) => {
        stoppedAgents.push(name);
      },
      createWorktree: async (o: { repo: string; branch: string; base?: string }) => {
        const wtPath = join(wtRoot, o.branch.replace("stampede/", ""));
        gitExec(o.repo, ["worktree", "add", "-b", o.branch, wtPath, o.base ?? "HEAD"]);
        return {
          workspaceId: `ws-${o.branch}`,
          rootPaneId: `ws-${o.branch}:p1`,
          path: wtPath,
          branch: o.branch,
          raw: {},
        };
      },
      removeWorktree: async () => {},
      startAgent: async (o: { name: string }) => ({ status: "started", name: o.name, attempts: [o.name], trustAccepted: false, raw: {} }),
      prompt: async (name: string) => {
        const wt2 = join(wtRoot, "t-retry-a2");
        mkdirSync(join(wt2, "src/svc"), { recursive: true });
        writeFileSync(join(wt2, "src/svc/index.ts"), "export const recovered = true;\n");
        gitExec(wt2, ["add", "."]);
        gitExec(wt2, ["commit", "-m", "feat(svc): complete on attempt 2"]);
        return { status: "done", interactiveReady: true, name, raw: {} };
      },
      readAgent: async () => "attempt 2 done",
    } as unknown as HerdrAdapter;

    const git = createGitAdapter();

    // 1. Reconcile fences w-attempt-1, preserves wt1 (with its partial file), and requeues t-retry as 'ready'
    const rec = await reconcile({ store, herdr, git }, { repo: repoDir, maxAttempts: 2 });
    assert.deepEqual(stoppedAgents, ["w-attempt-1"]);
    assert.equal(rec.tasks[0]!.action, "fenced_and_requeued");
    assert.equal(store.getTask("t-retry")!.state, "ready");
    assert.equal(existsSync(join(wt1, "src/svc/partial.ts")), true, "crashed attempt-1 worktree and partial file must be preserved");

    // 2. Run attempt 2: uses fresh branch 'stampede/t-retry-a2' without colliding with preserved 'stampede/t-retry'
    const runRes = await runTasks({ store, herdr, git }, { repo: repoDir, maxConcurrency: 1 });
    assert.equal(runRes.status, "verified");
    const afterRun = store.getTask("t-retry")!;
    assert.equal(afterRun.state, "verified");
    assert.equal(afterRun.attempt, 2);
    assert.equal(afterRun.branch, "stampede/t-retry-a2");

    // 3. Integrate attempt 2 into 'stampede/integration'
    const intRes = await integrateTasks(store, { repo: repoDir });
    assert.equal(intRes.status, "integrated");
    assert.equal(store.getTask("t-retry")!.state, "integrated");
    store.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P4 stale worker fencing: refuses to reassign task when expired worker cannot be confirmed stopped", async () => {
  const store = new Store(":memory:");
  planTasks(store, [{ id: "t-stuck", request: "Stuck worker", writeScope: ["src/s/**"], harness: "codex" }], "codex");
  store.claimLease("t-stuck", {
    workerId: "w-unfenceable",
    leaseToken: "tok",
    branch: "stampede/t-stuck",
    leaseExpiresAt: Date.now() - 10_000,
  });
  store.updateState("t-stuck", "running");

  const herdr = {
    // Even after stopAgent is called, getAgent still reports 'working'
    getAgent: async (name: string) => ({ name, status: "working", raw: {} }),
    stopAgent: async () => {},
  } as unknown as HerdrAdapter;

  const res = await reconcile({ store, herdr, git: createGitAdapter() }, { repo: "/repo", maxAttempts: 3 });
  assert.equal(res.tasks[0]!.action, "fencing_failed");
  assert.equal(store.getTask("t-stuck")!.state, "failed");
  // Must NOT be requeued to 'ready' while the old worker is still working
  assert.deepEqual(scheduleReady(store), []);
  store.close();
});

test("P4 pause / resume / stop lifecycle and schema version guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stampede-p4-ctl-"));
  try {
    const dbPath = join(dir, "state.db");
    const store = new Store(dbPath);
    planTasks(
      store,
      [
        { id: "t1", request: "Task 1", writeScope: ["src/1/**"], harness: "claude" },
        { id: "t2", request: "Task 2", writeScope: ["src/2/**"], harness: "codex" },
      ],
      "codex",
    );

    // Pause blocks new scheduling
    pauseCoordinator(store, "maintenance window");
    assert.equal(store.getCoordinatorStatus(), "paused");
    assert.deepEqual(scheduleReady(store), []);

    // Resume reconciles and restores scheduling
    const herdr = {
      getAgent: async (name: string) => ({ name, status: "idle", raw: {} }),
      stopAgent: async () => {},
    } as unknown as HerdrAdapter;
    await resumeCoordinator({ store, herdr, git: createGitAdapter() }, { repo: dir });
    assert.equal(store.getCoordinatorStatus(), "running");
    const leased = scheduleReady(store, { maxConcurrency: 1 });
    assert.equal(leased.length, 1);
    assert.equal(leased[0]!.taskId, "t1");

    // Stop fences active workers, cancels active + ready tasks, and preserves worktrees
    const stopRes = await stopCoordinator({ store, herdr }, "abort run");
    assert.equal(stopRes.status, "stopped");
    assert.deepEqual(stopRes.cancelledTasks.sort(), ["t1", "t2"]);
    assert.equal(store.getTask("t1")!.state, "cancelled");
    assert.equal(store.getTask("t2")!.state, "cancelled");
    store.close();

    // Bump PRAGMA user_version above SCHEMA_VERSION and verify Store refuses to open
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`);
    rawDb.close();
    assert.throws(() => new Store(dbPath), /unsupported database schema version/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
