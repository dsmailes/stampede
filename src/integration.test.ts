import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./storage/store.js";
import { planTasks, statusView } from "./coordinator.js";
import { integrateTasks } from "./integration.js";

function initFixtureRepo(): {
  tmp: string;
  repoDir: string;
  baseSha: string;
  gitExec: (cwd: string, args: string[]) => string;
  commitOnBranch: (branch: string, base: string, files: Record<string, string>, msg?: string) => string;
} {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-p3-"));
  const repoDir = join(tmp, "repo");
  mkdirSync(repoDir, { recursive: true });

  const gitExec = (cwd: string, args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  gitExec(repoDir, ["init", "-b", "main"]);
  gitExec(repoDir, ["config", "user.email", "test@stampede.local"]);
  gitExec(repoDir, ["config", "user.name", "Stampede Integration Test"]);
  mkdirSync(join(repoDir, "src/shared"), { recursive: true });
  writeFileSync(join(repoDir, "src/shared/common.ts"), "export const v = 1;\nLine 2\nLine 3\nLine 4\nLine 5\n");
  gitExec(repoDir, ["add", "."]);
  gitExec(repoDir, ["commit", "-m", "initial baseline"]);
  const baseSha = gitExec(repoDir, ["rev-parse", "HEAD"]);

  let wtCounter = 0;
  const commitOnBranch = (branch: string, base: string, files: Record<string, string>, msg = `commit on ${branch}`): string => {
    const wt = join(tmp, `wt-${++wtCounter}`);
    gitExec(repoDir, ["worktree", "add", "-b", branch, wt, base]);
    for (const [relPath, content] of Object.entries(files)) {
      const abs = join(wt, relPath);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, content);
    }
    gitExec(wt, ["add", "."]);
    gitExec(wt, ["commit", "-m", msg]);
    const sha = gitExec(wt, ["rev-parse", "HEAD"]);
    gitExec(repoDir, ["worktree", "remove", "--force", wt]);
    return sha;
  };

  return { tmp, repoDir, baseSha, gitExec, commitOnBranch };
}

function markVerifiedInStore(store: Store, id: string, branch: string, sha: string, baseSha: string, changedPaths: string[]): void {
  store.claimLease(id, { workerId: `w-${id}`, branch, leaseToken: `tok-${id}` });
  store.updateState(id, "running");
  store.setReport(id, { outcome: "verified", base: baseSha, changed_paths: changedPaths, commit: sha });
  store.updateState(id, "reported");
  store.setVerifiedCommit(id, sha);
  store.updateState(id, "verified");
}

test("P3 exit-gate (clean integration): two branches integrate into dedicated branch in topological order with validation passing", async () => {
  const { tmp, repoDir, baseSha, gitExec, commitOnBranch } = initFixtureRepo();
  try {
    const store = new Store(":memory:");
    planTasks(
      store,
      [
        {
          id: "task-a",
          request: "Add alpha module",
          writeScope: ["src/alpha/**"],
          validationCommands: ["node --version"],
          harness: "claude",
        },
        {
          id: "task-b",
          request: "Add beta module",
          writeScope: ["src/beta/**"],
          validationCommands: ["node --version"],
          harness: "codex",
        },
      ],
      "codex",
    );

    const shaA = commitOnBranch("stampede/task-a", baseSha, { "src/alpha/index.ts": "export const a = 'alpha';\n" });
    const shaB = commitOnBranch("stampede/task-b", baseSha, { "src/beta/index.ts": "export const b = 'beta';\n" });
    markVerifiedInStore(store, "task-a", "stampede/task-a", shaA, baseSha, ["src/alpha/index.ts"]);
    markVerifiedInStore(store, "task-b", "stampede/task-b", shaB, baseSha, ["src/beta/index.ts"]);

    const validatedCmds: string[] = [];
    const res = await integrateTasks(store, {
      repo: repoDir,
      integrationBranch: "stampede/integration",
      targetBranch: "main",
      approvalPolicy: "require_approval",
      validationPolicy: {
        allowedCommands: ["node --version"],
        projectCommands: ["npm test"],
      },
      commandRunner: async (bin, args) => {
        validatedCmds.push([bin, ...args].join(" "));
        return { code: 0, stdout: "ok", stderr: "" };
      },
    });

    assert.equal(res.status, "integrated");
    assert.equal(res.tasks.length, 2);
    assert.equal(res.tasks[0]!.status, "integrated");
    assert.equal(res.tasks[1]!.status, "integrated");
    // Approval policy defaults to require_approval: user's main branch is untouched until approved
    assert.equal(res.targetMergeStatus, "pending_approval");
    assert.equal(gitExec(repoDir, ["rev-parse", "HEAD"]), baseSha);

    // Both tasks are now in state 'integrated' in durable store
    assert.equal(store.getTask("task-a")!.state, "integrated");
    assert.equal(store.getTask("task-b")!.state, "integrated");
    assert.equal(statusView(store).summary.integrated, 2);
    assert.deepEqual(statusView(store).integration_queue, []);

    // Verify dedicated branch 'stampede/integration' has both files committed
    const treeFiles = gitExec(repoDir, ["ls-tree", "-r", "--name-only", "stampede/integration"]).split(/\r?\n/);
    assert.ok(treeFiles.includes("src/alpha/index.ts"));
    assert.ok(treeFiles.includes("src/beta/index.ts"));
    assert.equal(validatedCmds.length, 4); // 2 commands (task + project) x 2 tasks
    store.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P3 exit-gate (overlapping changes blocked): deliberately overlapping independent changes are blocked and escalated, never silently overwritten", async () => {
  const { tmp, repoDir, baseSha, gitExec, commitOnBranch } = initFixtureRepo();
  try {
    const store = new Store(":memory:");
    planTasks(
      store,
      [
        {
          id: "task-1",
          request: "Edit shared common.ts (worker 1)",
          writeScope: ["src/shared/**"],
          harness: "claude",
        },
        {
          id: "task-2",
          request: "Edit shared common.ts (worker 2 overlapping)",
          writeScope: ["src/shared/**"],
          harness: "codex",
        },
      ],
      "codex",
    );

    // Even if worker 1 edits line 1 and worker 2 edits line 5 (which git 3-way merge might auto-merge),
    // independent tasks modifying the same file must be blocked and escalated!
    const sha1 = commitOnBranch("stampede/task-1", baseSha, {
      "src/shared/common.ts": "export const v = 100;\nLine 2\nLine 3\nLine 4\nLine 5\n",
    });
    const sha2 = commitOnBranch("stampede/task-2", baseSha, {
      "src/shared/common.ts": "export const v = 1;\nLine 2\nLine 3\nLine 4\nLine 500\n",
    });
    markVerifiedInStore(store, "task-1", "stampede/task-1", sha1, baseSha, ["src/shared/common.ts"]);
    markVerifiedInStore(store, "task-2", "stampede/task-2", sha2, baseSha, ["src/shared/common.ts"]);

    const res = await integrateTasks(store, {
      repo: repoDir,
      integrationBranch: "stampede/integration",
    });

    assert.equal(res.status, "blocked");
    assert.equal(res.tasks[0]!.taskId, "task-1");
    assert.equal(res.tasks[0]!.status, "integrated");

    assert.equal(res.tasks[1]!.taskId, "task-2");
    assert.equal(res.tasks[1]!.status, "overlap_blocked");
    assert.deepEqual(res.tasks[1]!.conflictingPaths, ["src/shared/common.ts"]);
    assert.ok(res.tasks[1]!.resolutionProposal, "must generate a bounded conflict-resolution task proposal");
    assert.deepEqual(res.tasks[1]!.resolutionProposal!.write_scope, ["src/shared/common.ts"]);

    // Verify task-2 was moved to 'blocked' and both worker branches are preserved intact
    assert.equal(store.getTask("task-1")!.state, "integrated");
    assert.equal(store.getTask("task-2")!.state, "blocked");
    assert.equal(gitExec(repoDir, ["rev-parse", "refs/heads/stampede/task-1"]), sha1);
    assert.equal(gitExec(repoDir, ["rev-parse", "refs/heads/stampede/task-2"]), sha2);
    store.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P3 git merge conflict detection: aborts failed merge cleanly, preserves branches, and blocks downstream dependents", async () => {
  const { tmp, repoDir, baseSha, gitExec, commitOnBranch } = initFixtureRepo();
  try {
    const store = new Store(":memory:");
    planTasks(
      store,
      [
        { id: "t1", request: "Update common", writeScope: ["src/shared/**"], harness: "claude" },
        { id: "t2", request: "Conflicting update on common", writeScope: ["src/shared/**"], dependsOn: ["t1"], harness: "codex" },
        { id: "t3", request: "Depends on t2", writeScope: ["src/final/**"], dependsOn: ["t2"], harness: "claude" },
      ],
      "codex",
    );

    // Both t1 and t2 branched from baseSha and edited line 1 of src/shared/common.ts differently
    const sha1 = commitOnBranch("stampede/t1", baseSha, { "src/shared/common.ts": "export const v = 'from-t1';\n" });
    const sha2 = commitOnBranch("stampede/t2", baseSha, { "src/shared/common.ts": "export const v = 'from-t2';\n" });
    const sha3 = commitOnBranch("stampede/t3", baseSha, { "src/final/out.ts": "export const done = true;\n" });
    markVerifiedInStore(store, "t1", "stampede/t1", sha1, baseSha, ["src/shared/common.ts"]);
    markVerifiedInStore(store, "t2", "stampede/t2", sha2, baseSha, ["src/shared/common.ts"]);
    markVerifiedInStore(store, "t3", "stampede/t3", sha3, baseSha, ["src/final/out.ts"]);

    const res = await integrateTasks(store, {
      repo: repoDir,
      integrationBranch: "stampede/integration",
    });

    assert.equal(res.status, "blocked");
    assert.equal(res.tasks[0]!.status, "integrated"); // t1 merged cleanly
    assert.equal(res.tasks[1]!.status, "conflict"); // t2 hit git merge conflict, aborted cleanly
    assert.deepEqual(res.tasks[1]!.conflictingPaths, ["src/shared/common.ts"]);
    assert.equal(res.tasks[2]!.status, "blocked_by_dependency"); // t3 blocked because t2 did not integrate

    // Integration branch contains t1's change cleanly with no conflict markers
    const contentOnIntegration = gitExec(repoDir, ["show", "stampede/integration:src/shared/common.ts"]);
    assert.equal(contentOnIntegration, "export const v = 'from-t1';");
    store.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P3 post-merge validation failure: rolls back integration branch to pre-merge commit and blocks task", async () => {
  const { tmp, repoDir, baseSha, gitExec, commitOnBranch } = initFixtureRepo();
  try {
    const store = new Store(":memory:");
    planTasks(
      store,
      [
        { id: "good", request: "Good feature", writeScope: ["src/good/**"], harness: "claude" },
        { id: "bad", request: "Breaks tests", writeScope: ["src/bad/**"], validationCommands: ["npm test"], harness: "codex" },
      ],
      "codex",
    );

    const shaGood = commitOnBranch("stampede/good", baseSha, { "src/good/a.ts": "export const ok = 1;\n" });
    const shaBad = commitOnBranch("stampede/bad", baseSha, { "src/bad/b.ts": "export const broken = 1;\n" });
    markVerifiedInStore(store, "good", "stampede/good", shaGood, baseSha, ["src/good/a.ts"]);
    markVerifiedInStore(store, "bad", "stampede/bad", shaBad, baseSha, ["src/bad/b.ts"]);

    const res = await integrateTasks(store, {
      repo: repoDir,
      integrationBranch: "stampede/integration",
      validationPolicy: { allowedCommands: ["npm test"] },
      commandRunner: async () => ({ code: 1, stdout: "", stderr: "test suite failed" }),
    });

    assert.equal(res.status, "blocked");
    assert.equal(res.tasks[0]!.status, "integrated");
    assert.equal(res.tasks[1]!.status, "validation_failed");
    assert.equal(store.getTask("good")!.state, "integrated");
    assert.equal(store.getTask("bad")!.state, "blocked");

    // Verify 'bad' commit was rolled back from stampede/integration (src/bad/b.ts is NOT on stampede/integration)
    const files = gitExec(repoDir, ["ls-tree", "-r", "--name-only", "stampede/integration"]).split(/\r?\n/);
    assert.ok(files.includes("src/good/a.ts"));
    assert.ok(!files.includes("src/bad/b.ts"));
    // Worker branch stampede/bad is still preserved for inspection
    assert.equal(gitExec(repoDir, ["rev-parse", "refs/heads/stampede/bad"]), shaBad);
    void readFileSync;
    store.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
