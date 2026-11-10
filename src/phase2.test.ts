import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./storage/store.js";
import { planTasks, runTasks, statusView, formatStatus } from "./coordinator.js";
import type { HerdrAdapter } from "./adapters/herdr.js";
import { createGitAdapter, classifyScope, type GitAdapter } from "./adapters/git.js";

const SHA_BASE = "0".repeat(40);
const SHA_1 = "1".repeat(40);
const SHA_2 = "2".repeat(40);
const SHA_3 = "3".repeat(40);

test("P2 planTasks (sta-vcd8): persists multi-task DAG in topological order, supports dry-run, rejects invalid graphs", () => {
  const store = new Store(":memory:");
  const spec = [
    // Deliberately provide dependent task t3 before its dependencies t1, t2
    { id: "t3", request: "integrate both", writeScope: ["src/app/**"], dependsOn: ["t1", "t2"], harness: "claude" },
    { id: "t1", request: "build module A", writeScope: ["src/a/**"], harness: "claude" },
    { id: "t2", request: "build module B", writeScope: ["src/b/**"], harness: "codex" },
  ];

  // Dry-run returns topologically ordered contracts without persisting
  const dryContracts = planTasks(store, spec, "codex", true);
  assert.deepEqual(dryContracts.map((c) => c.id), ["t1", "t2", "t3"]);
  assert.equal(store.listTasks().length, 0);

  // Real plan persists all 3 tasks in topological order as proposed -> ready
  const planned = planTasks(store, spec, "codex", false);
  assert.deepEqual(planned.map((c) => c.id), ["t1", "t2", "t3"]);
  assert.deepEqual(store.listTasks().map((r) => r.contract.id), ["t1", "t2", "t3"]);
  assert.deepEqual(store.getTask("t3")!.contract.depends_on, ["t1", "t2"]);
  assert.equal(store.getTask("t1")!.state, "ready");
  assert.equal(store.getTask("t2")!.state, "ready");
  assert.equal(store.getTask("t3")!.state, "ready");

  // Invalid graphs (cycle, missing dep, duplicate id) are rejected and nothing extra is persisted
  assert.throws(
    () =>
      planTasks(
        store,
        [
          { id: "c1", request: "x", writeScope: ["src/c1/**"], dependsOn: ["c2"] },
          { id: "c2", request: "y", writeScope: ["src/c2/**"], dependsOn: ["c1"] },
        ],
        "codex",
      ),
    /cycle/i,
  );
  assert.throws(
    () => planTasks(store, [{ id: "m1", request: "x", writeScope: ["src/m/**"], dependsOn: ["nope"] }], "codex"),
    /missing dependency 'nope'/,
  );
  assert.throws(
    () => planTasks(store, [{ id: "t1", request: "dup", writeScope: ["src/a/**"] }], "codex"),
    /duplicate id/,
  );
  store.close();
});

test("P2 runTasks (sta-kp72): runs 2 ready tasks concurrently in separate worktrees, leases each once, then runs dependent task", async () => {
  const store = new Store(":memory:");
  planTasks(
    store,
    [
      { id: "t1", request: "add module a", writeScope: ["src/a/**"], harness: "claude" },
      { id: "t2", request: "add module b", writeScope: ["src/b/**"], harness: "codex" },
      { id: "t3", request: "wire a and b", writeScope: ["src/wire/**"], dependsOn: ["t1", "t2"], harness: "claude" },
    ],
    "codex",
  );

  let inFlightPrompts = 0;
  let maxConcurrentPrompts = 0;
  const startedHarnesses = new Map<string, string>();

  let releaseWave1!: () => void;
  const wave1Barrier = new Promise<void>((resolve) => {
    releaseWave1 = resolve;
  });

  const herdr = {
    integrationStatus: async () => "claude: installed\ncodex: installed\n",
    createWorktree: async (o: { branch: string }) => {
      const taskId = o.branch.replace("stampede/", "");
      return {
        workspaceId: `ws-${taskId}`,
        rootPaneId: `ws-${taskId}:p1`,
        path: `/wt/${taskId}`,
        branch: o.branch,
        raw: {},
      };
    },
    removeWorktree: async () => {},
    startAgent: async (o: { name: string; kind: string }) => {
      startedHarnesses.set(o.name, o.kind);
      return { status: "started", name: o.name, attempts: [o.name], trustAccepted: false, raw: {} };
    },
    getAgent: async (name: string) => ({ name, status: "idle", raw: {} }),
    prompt: async (name: string) => {
      inFlightPrompts++;
      if (inFlightPrompts > maxConcurrentPrompts) maxConcurrentPrompts = inFlightPrompts;
      if (inFlightPrompts === 2) {
        // Both t1 and t2 are inside prompt() at the exact same time!
        releaseWave1();
      }
      if (name.includes("t1") || name.includes("t2")) {
        await wave1Barrier;
      }
      inFlightPrompts--;
      return { status: "done", interactiveReady: true, name, raw: {} };
    },
    readAgent: async (name: string) => `completed by ${name}`,
  } as unknown as HerdrAdapter;

  const shaByWt: Record<string, string> = {
    "/wt/t1": SHA_1,
    "/wt/t2": SHA_2,
    "/wt/t3": SHA_3,
  };
  const fileByWt: Record<string, string> = {
    "/wt/t1": "src/a/index.ts",
    "/wt/t2": "src/b/index.ts",
    "/wt/t3": "src/wire/index.ts",
  };

  const git = {
    headSha: async (wt: string) => shaByWt[wt] ?? SHA_BASE,
    currentBranch: async (wt: string) => `stampede/${wt.split("/").pop()}`,
    changedPaths: async () => [],
    changedPathsSince: async (wt: string) => [{ path: fileByWt[wt]!, status: "added" }],
    checkScope: (c: { path: string }[], s: string[]) => classifyScope(c.map((x) => x.path), s),
    verifyCommit: async (wt: string) => ({ ok: true, sha: shaByWt[wt]! }),
  } as unknown as GitAdapter;

  const outcome = await runTasks({ store, herdr, git }, { repo: "/repo", maxConcurrency: 2 });
  assert.equal(outcome.status, "verified");
  assert.equal(outcome.results.length, 3);
  assert.deepEqual(outcome.blockedTaskIds, []);

  // Prove t1 and t2 ran concurrently
  assert.equal(maxConcurrentPrompts, 2);

  // Prove each task was leased exactly once
  for (const id of ["t1", "t2", "t3"]) {
    const rec = store.getTask(id)!;
    assert.equal(rec.state, "verified");
    assert.equal(rec.attempt, 1);
    const leaseEvents = store.listEvents(id).filter((e) => e.to_state === "leased");
    assert.equal(leaseEvents.length, 1);
  }

  // Prove t3 started only after t1 and t2 were verified
  const t1VerifiedTs = store.listEvents("t1").find((e) => e.to_state === "verified")!.ts;
  const t2VerifiedTs = store.listEvents("t2").find((e) => e.to_state === "verified")!.ts;
  const t3LeasedTs = store.listEvents("t3").find((e) => e.to_state === "leased")!.ts;
  assert.ok(t3LeasedTs >= t1VerifiedTs && t3LeasedTs >= t2VerifiedTs);

  // Prove preferred_harness routing held (t1 -> claude, t2 -> codex)
  assert.equal(outcome.results.find((r) => r.taskId === "t1")!.harness, "claude");
  assert.equal(outcome.results.find((r) => r.taskId === "t2")!.harness, "codex");
  store.close();
});

test("P2 runTasks (sta-kp72): stopOnFirstFailure stops scheduling further tasks and leaves dependents blocked", async () => {
  const store = new Store(":memory:");
  planTasks(
    store,
    [
      { id: "t1", request: "fails", writeScope: ["src/a/**"], harness: "claude" },
      { id: "t2", request: "queued", writeScope: ["src/b/**"], harness: "codex" },
      { id: "t3", request: "depends on t1", writeScope: ["src/c/**"], dependsOn: ["t1"], harness: "claude" },
    ],
    "codex",
  );

  const herdr = {
    integrationStatus: async () => "",
    createWorktree: async (o: { branch: string }) => {
      const id = o.branch.replace("stampede/", "");
      return { workspaceId: `w-${id}`, rootPaneId: `w-${id}:p1`, path: `/wt/${id}`, branch: o.branch, raw: {} };
    },
    removeWorktree: async () => {},
    startAgent: async (o: { name: string }) => ({ status: "started", name: o.name, attempts: [o.name], trustAccepted: false, raw: {} }),
    getAgent: async (name: string) => ({ name, status: "idle", raw: {} }),
    prompt: async (name: string) => ({ status: name.includes("t1") ? "blocked" : "done", interactiveReady: true, name, raw: {} }),
    readAgent: async () => "",
  } as unknown as HerdrAdapter;

  const git = {
    headSha: async (wt: string) => (wt.startsWith("/wt/") ? SHA_1 : SHA_BASE),
    currentBranch: async (wt: string) => `stampede/${wt.split("/").pop()}`,
    changedPaths: async () => [],
    changedPathsSince: async () => [{ path: "src/b/x.ts", status: "added" }],
    checkScope: (c: { path: string }[], s: string[]) => classifyScope(c.map((x) => x.path), s),
    verifyCommit: async () => ({ ok: true, sha: SHA_1 }),
  } as unknown as GitAdapter;

  // With maxConcurrency: 1 and stopOnFirstFailure: true, t1 fails as needs_human, so neither t2 nor t3 is scheduled
  const res = await runTasks({ store, herdr, git }, { repo: "/repo", maxConcurrency: 1, stopOnFirstFailure: true });
  assert.equal(res.status, "needs_human");
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0]!.taskId, "t1");
  assert.equal(store.getTask("t2")!.state, "ready");
  assert.equal(store.getTask("t2")!.attempt, 0);
  assert.deepEqual(res.blockedTaskIds, ["t3"]);
  store.close();
});

test("P2 statusView & formatStatus (sta-4a10): reports per-task state, harness, branch, and DAG blockers", () => {
  const store = new Store(":memory:");
  planTasks(
    store,
    [
      { id: "t1", request: "Shared model", writeScope: ["src/model/**"], harness: "claude" },
      { id: "t2", request: "Profile repo", writeScope: ["src/repo/**"], dependsOn: ["t1"], harness: "codex" },
      { id: "t3", request: "Profile UI", writeScope: ["src/ui/**"], dependsOn: ["t1"], harness: "claude" },
      { id: "t4", request: "E2E tests", writeScope: ["tests/**"], dependsOn: ["t2", "t3"], harness: "codex" },
    ],
    "codex",
  );

  // Move t1 -> verified, t2 -> running, leave t3 ready, t4 waiting on t2,t3
  store.claimLease("t1", { workerId: "w1", branch: "stampede/t1", worktreePath: "/wt/t1", leaseToken: "tok1" });
  store.updateState("t1", "running");
  store.updateState("t1", "reported");
  store.setVerifiedCommit("t1", SHA_1);
  store.updateState("t1", "verified");

  store.claimLease("t2", { workerId: "w2", branch: "stampede/t2", worktreePath: "/wt/t2", leaseToken: "tok2" });
  store.updateState("t2", "running");

  const view = statusView(store);
  const byId = new Map(view.tasks.map((t) => [t.id, t]));

  assert.equal(byId.get("t1")!.dag_status, "verified");
  assert.equal(byId.get("t1")!.harness, "claude");
  assert.equal(byId.get("t1")!.branch, "stampede/t1");
  assert.deepEqual(byId.get("t1")!.blockers, []);

  assert.equal(byId.get("t2")!.dag_status, "active");
  assert.equal(byId.get("t2")!.state, "running");
  assert.equal(byId.get("t2")!.harness, "codex");

  assert.equal(byId.get("t3")!.dag_status, "ready");
  assert.deepEqual(byId.get("t3")!.blockers, []);

  assert.equal(byId.get("t4")!.dag_status, "waiting");
  assert.deepEqual(byId.get("t4")!.blockers, ["t2", "t3"]);

  assert.deepEqual(view.ready_tasks, ["t3"]);
  assert.deepEqual(view.blocked_tasks, ["t4"]);
  assert.deepEqual(view.integration_queue, ["t1"]);
  assert.equal(view.summary.verified, 1);
  assert.equal(view.summary.active, 1);
  assert.equal(view.summary.ready, 1);
  assert.equal(view.summary.waiting, 1);

  const formatted = formatStatus(view);
  assert.match(formatted, /\[verified\]\s+t1/);
  assert.match(formatted, /\[running\]\s+t2/);
  assert.match(formatted, /\[ready\]\s+t3/);
  assert.match(formatted, /\[waiting\]\s+t4.*depends on t2,t3/);
  assert.match(formatted, /Integration queue: t1/);
  store.close();
});

test("P2 exit-gate validation (sta-le3s): two concurrent workers in real isolated git worktrees with restart persistence", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-p2-gate-"));
  try {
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
    gitExec(repoDir, ["config", "user.name", "Stampede Gate"]);
    writeFileSync(join(repoDir, "README.md"), "# Fixture\n");
    gitExec(repoDir, ["add", "README.md"]);
    gitExec(repoDir, ["commit", "-m", "initial commit"]);
    const baseSha = gitExec(repoDir, ["rev-parse", "HEAD"]);

    // 1. Plan two independent tasks for two harnesses (claude + codex) into durable SQLite state
    const store1 = new Store(dbPath);
    planTasks(
      store1,
      [
        { id: "task-alpha", request: "Add alpha service", writeScope: ["src/alpha/**"], harness: "claude" },
        { id: "task-beta", request: "Add beta service", writeScope: ["src/beta/**"], harness: "codex" },
      ],
      "codex",
    );
    store1.close();

    // 2. Reopen store (simulating coordinator restart before run) and run both concurrently against real git worktrees
    const store2 = new Store(dbPath);
    const git = createGitAdapter();
    const wtByAgent = new Map<string, { path: string; taskId: string }>();
    let activeWorkers = 0;
    let peakWorkers = 0;
    let bothStartedResolve!: () => void;
    const bothStarted = new Promise<void>((r) => {
      bothStartedResolve = r;
    });

    const herdr = {
      integrationStatus: async () => "claude: installed\ncodex: installed\n",
      createWorktree: async (o: { repo: string; branch: string; base?: string }) => {
        const taskId = o.branch.replace("stampede/", "");
        const wtPath = join(wtRoot, taskId);
        gitExec(o.repo, ["worktree", "add", "-b", o.branch, wtPath, o.base ?? "HEAD"]);
        return {
          workspaceId: `ws-${taskId}`,
          rootPaneId: `ws-${taskId}:p1`,
          path: wtPath,
          branch: o.branch,
          raw: {},
        };
      },
      removeWorktree: async () => {},
      startAgent: async (o: { name: string; paneId: string }) => {
        const taskId = o.paneId.replace("ws-", "").replace(":p1", "");
        wtByAgent.set(o.name, { path: join(wtRoot, taskId), taskId });
        return { status: "started", name: o.name, attempts: [o.name], trustAccepted: false, raw: {} };
      },
      getAgent: async (name: string) => ({ name, status: "idle", raw: {} }),
      prompt: async (name: string) => {
        activeWorkers++;
        if (activeWorkers > peakWorkers) peakWorkers = activeWorkers;
        if (activeWorkers === 2) bothStartedResolve();
        await bothStarted;

        const info = wtByAgent.get(name)!;
        const subDir = info.taskId === "task-alpha" ? "alpha" : "beta";
        const targetDir = join(info.path, "src", subDir);
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(join(targetDir, "index.ts"), `export const name = "${subDir}";\n`);
        gitExec(info.path, ["add", "."]);
        gitExec(info.path, ["commit", "-m", `feat(${subDir}): implement ${subDir}`]);

        activeWorkers--;
        return { status: "done", interactiveReady: true, name, raw: {} };
      },
      readAgent: async (name: string) => `committed ${name}`,
    } as unknown as HerdrAdapter;

    const runOutcome = await runTasks({ store: store2, herdr, git }, { repo: repoDir, maxConcurrency: 2 });
    store2.close();

    assert.equal(runOutcome.status, "verified");
    assert.equal(runOutcome.results.length, 2);
    assert.equal(peakWorkers, 2, "both workers must execute concurrently");

    // 3. Reopen durable SQLite store after completion and verify restart-safe state, commits, and isolation
    const store3 = new Store(dbPath);
    const alpha = store3.getTask("task-alpha")!;
    const beta = store3.getTask("task-beta")!;
    assert.equal(alpha.state, "verified");
    assert.equal(beta.state, "verified");
    assert.equal(alpha.attempt, 1, "task-alpha leased exactly once");
    assert.equal(beta.attempt, 1, "task-beta leased exactly once");
    assert.notEqual(alpha.worker_id, beta.worker_id);
    assert.notEqual(alpha.worktree_path, beta.worktree_path);
    assert.notEqual(alpha.verified_commit, beta.verified_commit);

    // Source checkout untouched
    assert.equal(gitExec(repoDir, ["rev-parse", "HEAD"]), baseSha);

    // No cross-worktree modification: alpha only touched src/alpha/index.ts, beta only touched src/beta/index.ts
    const alphaFiles = await git.changedPathsSince(alpha.worktree_path!, baseSha);
    const betaFiles = await git.changedPathsSince(beta.worktree_path!, baseSha);
    assert.deepEqual(alphaFiles.map((f) => f.path), ["src/alpha/index.ts"]);
    assert.deepEqual(betaFiles.map((f) => f.path), ["src/beta/index.ts"]);

    // Second runTasks invocation after restart is a no-op (no duplicate execution)
    const rerun = await runTasks({ store: store3, herdr, git }, { repo: repoDir, maxConcurrency: 2 });
    assert.equal(rerun.results.length, 0);
    assert.equal(store3.getTask("task-alpha")!.attempt, 1);
    assert.equal(store3.getTask("task-beta")!.attempt, 1);
    store3.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
