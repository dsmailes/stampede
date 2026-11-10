import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initProject,
  SWARM_POLICY_MARKER_START,
  planTasks,
  runTasks,
  statusView,
  formatStatus,
  integrateTasks,
} from "./coordinator.js";
import { Store } from "./storage/store.js";
import { createGitAdapter } from "./adapters/git.js";
import type { HerdrAdapter } from "./adapters/herdr.js";

test("P6 initProject: proposes changes by default without writing; --apply appends without overwriting existing AGENTS.md or CLAUDE.md", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-init-"));
  try {
    writeFileSync(join(tmp, "AGENTS.md"), "# Existing Project Rules\n\nAlways run linter.\n", "utf8");
    writeFileSync(join(tmp, "CLAUDE.md"), "# Custom Claude Notes\n", "utf8");

    const probeRunner = async (bin: string) => ({ code: 0, stdout: `${bin} 1.0.0\n`, stderr: "" });

    // 1. Default dry-run preview does not modify files on disk
    const preview = await initProject({ repo: tmp, apply: false, probeRunner, skillDirs: [] });
    assert.equal(preview.applied, false);
    assert.equal(preview.harnesses.claude!.installed, true);
    assert.equal(preview.harnesses.codex!.installed, true);
    assert.ok(!readFileSync(join(tmp, "AGENTS.md"), "utf8").includes(SWARM_POLICY_MARKER_START));
    assert.ok(!readFileSync(join(tmp, "CLAUDE.md"), "utf8").includes("@AGENTS.md"));
    assert.equal(existsSync(join(tmp, ".gitignore")), false);

    // 2. apply: true appends the delimited policy section while preserving existing content
    const applied = await initProject({ repo: tmp, apply: true, probeRunner, skillDirs: [] });
    assert.equal(applied.applied, true);
    const agentsAfter = readFileSync(join(tmp, "AGENTS.md"), "utf8");
    assert.ok(agentsAfter.startsWith("# Existing Project Rules\n\nAlways run linter.\n"));
    assert.ok(agentsAfter.includes(SWARM_POLICY_MARKER_START));

    const claudeAfter = readFileSync(join(tmp, "CLAUDE.md"), "utf8");
    assert.ok(claudeAfter.startsWith("# Custom Claude Notes\n"));
    assert.ok(claudeAfter.includes("@AGENTS.md"));
    assert.ok(readFileSync(join(tmp, ".gitignore"), "utf8").includes(".stampede-state/"));

    // 3. Re-running initProject --apply is idempotent (no duplicate sections)
    const second = await initProject({ repo: tmp, apply: true, probeRunner, skillDirs: [] });
    assert.ok(second.proposals.every((p) => p.action === "none"));
    assert.equal(readFileSync(join(tmp, "AGENTS.md"), "utf8"), agentsAfter);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P6 exit-gate end-to-end flow: initialise -> preview & approve plan -> execute two workers -> inspect status -> obtain validated integration branch", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-p6-e2e-"));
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
    gitExec(repoDir, ["config", "user.email", "dev@stampede.local"]);
    gitExec(repoDir, ["config", "user.name", "Stampede E2E"]);

    // Step 1: Initialise project with AGENTS.md & CLAUDE.md
    await initProject({
      repo: repoDir,
      apply: true,
      probeRunner: async (bin) => ({ code: 0, stdout: `${bin} 1.0.0\n`, stderr: "" }),
      skillDirs: [],
    });
    gitExec(repoDir, ["add", "."]);
    gitExec(repoDir, ["commit", "-m", "chore: initialize project with Stampede swarm policy"]);
    const baselineSha = gitExec(repoDir, ["rev-parse", "HEAD"]);

    // Step 2: Preview 2-task plan (--dry-run), then approve & persist into SQLite
    const store = new Store(dbPath);
    const planSpec = [
      {
        id: "profile-repo",
        request: "Implement ProfileRepository",
        writeScope: ["src/profile/**"],
        validationCommands: ["node --version"],
        harness: "codex",
      },
      {
        id: "profile-ui",
        request: "Implement ProfileView",
        writeScope: ["src/ui/**"],
        validationCommands: ["node --version"],
        harness: "claude",
      },
    ];
    const preview = planTasks(store, planSpec, "claude", true);
    assert.equal(preview.length, 2);
    assert.equal(store.listTasks().length, 0);

    planTasks(store, planSpec, "claude", false);
    assert.equal(statusView(store).summary.ready, 2);

    // Step 3: Execute two workers concurrently in isolated worktrees
    const git = createGitAdapter();
    const wtByAgent = new Map<string, { path: string; taskId: string }>();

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
      stopAgent: async () => {},
      startAgent: async (o: { name: string; paneId: string }) => {
        const taskId = o.paneId.replace("ws-", "").replace(":p1", "");
        wtByAgent.set(o.name, { path: join(wtRoot, taskId), taskId });
        return { status: "started", name: o.name, attempts: [o.name], trustAccepted: false, raw: {} };
      },
      getAgent: async (name: string) => ({ name, status: "idle", raw: {} }),
      prompt: async (name: string) => {
        const info = wtByAgent.get(name)!;
        if (info.taskId === "profile-repo") {
          mkdirSync(join(info.path, "src/profile"), { recursive: true });
          writeFileSync(join(info.path, "src/profile/repo.ts"), "export class ProfileRepository {}\n");
        } else {
          mkdirSync(join(info.path, "src/ui"), { recursive: true });
          writeFileSync(join(info.path, "src/ui/view.ts"), "export class ProfileView {}\n");
        }
        gitExec(info.path, ["add", "."]);
        gitExec(info.path, ["commit", "-m", `feat: complete ${info.taskId}`]);
        return { status: "done", interactiveReady: true, name, raw: {} };
      },
      readAgent: async (name: string) => `done ${name}`,
    } as unknown as HerdrAdapter;

    const runRes = await runTasks({ store, herdr, git }, { repo: repoDir, maxConcurrency: 2 });
    assert.equal(runRes.status, "verified");

    // Step 4: Inspect status before integration
    const preIntStatus = statusView(store);
    assert.equal(preIntStatus.summary.verified, 2);
    assert.deepEqual(preIntStatus.integration_queue, ["profile-repo", "profile-ui"]);
    assert.match(formatStatus(preIntStatus), /Integration queue: profile-repo, profile-ui/);

    // Step 5: Integrate both verified branches onto 'stampede/integration' with validation passing
    const intRes = await integrateTasks(store, {
      repo: repoDir,
      integrationBranch: "stampede/integration",
      baseline: baselineSha,
      validationPolicy: {
        allowedCommands: ["node --version"],
      },
    });
    assert.equal(intRes.status, "integrated");
    assert.equal(intRes.tasks.length, 2);

    const postIntStatus = statusView(store);
    assert.equal(postIntStatus.summary.integrated, 2);
    assert.deepEqual(postIntStatus.integration_queue, []);

    // Confirm both files exist on the validated 'stampede/integration' branch while 'main' was untouched
    const integratedFiles = gitExec(repoDir, ["ls-tree", "-r", "--name-only", "stampede/integration"]).split(/\r?\n/);
    assert.ok(integratedFiles.includes("src/profile/repo.ts"));
    assert.ok(integratedFiles.includes("src/ui/view.ts"));
    assert.equal(gitExec(repoDir, ["rev-parse", "HEAD"]), baselineSha);
    store.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
