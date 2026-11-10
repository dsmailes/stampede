import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSingleHarness,
  parseHarnessList,
  saveSetup,
  loadSetup,
  extractPlanMarker,
  validateLeaderPlan,
  loginHarnesses,
  runCoordinatedStampede,
  installHerdrAppMod,
} from "./console.js";
import { Store } from "./storage/store.js";
import { createGitAdapter } from "./adapters/git.js";
import type { HerdrAdapter } from "./adapters/herdr.js";

test("console: parseSingleHarness and parseHarnessList accept names, numbers, and defaults", () => {
  assert.equal(parseSingleHarness("", "claude"), "claude");
  assert.equal(parseSingleHarness("1", "codex"), "claude");
  assert.equal(parseSingleHarness("2", "claude"), "codex");
  assert.equal(parseSingleHarness("gemini", "claude"), "gemini");
  assert.throws(() => parseSingleHarness("not-a-harness", "claude"), /Unknown harness/);

  assert.deepEqual(parseHarnessList("", ["claude", "codex"]), ["claude", "codex"]);
  assert.deepEqual(parseHarnessList("1, 2, 3, 1", ["claude"]), ["claude", "codex", "gemini"]);
  assert.deepEqual(parseHarnessList("opencode, aider, amp", ["claude"]), ["opencode", "aider", "amp"]);
});

test("console: saveSetup and loadSetup persist Leader and Worker choices", () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-setup-"));
  try {
    const setupFile = join(tmp, "config", "setup.json");
    assert.equal(loadSetup(setupFile), null);
    saveSetup({ leader: "claude", workers: ["codex", "gemini", "aider"] }, setupFile);
    assert.deepEqual(loadSetup(setupFile), {
      leader: "claude",
      workers: ["codex", "gemini", "aider"],
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("console: extractPlanMarker parses clean and TUI-wrapped STAMPEDE_PLAN markers while ignoring instructional examples", () => {
  const marker = "STAMPEDE_PLAN_a1b2c3d4:";
  const wrappedPane = [
    `Remember to emit ${marker} <single-line JSON> when approved.`,
    `╭──────────────────────────────────────────╮`,
    `│ ${marker} {"title":"Parallel Auth",      │`,
    `│ "approvedByUser":true,"tasks":[{"id":    │`,
    `│ "auth-api","request":"Build auth API",   │`,
    `│ "write_scope":["src/api/**"],            │`,
    `│ "preferred_harness":"codex"}]}           │`,
    `╰──────────────────────────────────────────╯`,
  ].join("\n");

  const parsed = extractPlanMarker(wrappedPane, marker);
  assert.ok(parsed);
  const check = validateLeaderPlan(parsed, "claude");
  assert.equal(check.ok, true);
  if (check.ok) {
    assert.equal(check.plan.title, "Parallel Auth");
    assert.equal(check.plan.tasks.length, 1);
    assert.equal(check.plan.tasks[0]!.id, "auth-api");
    assert.equal(check.plan.tasks[0]!.harness, "codex");
    assert.deepEqual(check.plan.tasks[0]!.writeScope, ["src/api/**"]);
  }
});

test("console: validateLeaderPlan rejects unapproved plans or missing write_scope", () => {
  const unapproved = validateLeaderPlan(
    {
      title: "Draft Plan",
      approvedByUser: false,
      tasks: [{ id: "t1", request: "Do work", write_scope: ["src/**"] }],
    },
    "claude",
  );
  assert.equal(unapproved.ok, false);

  const missingScope = validateLeaderPlan(
    {
      title: "Approved Plan",
      approvedByUser: true,
      tasks: [{ id: "t1", request: "Do work", write_scope: [] }],
    },
    "claude",
  );
  assert.equal(missingScope.ok, false);
});

test("console: loginHarnesses opens tabs in Herdr, auto-closes already-ready harnesses, and waits on interactive login when needed", async () => {
  const installedHooks: string[] = [];
  const createdTabs: string[] = [];
  const closedTabs: string[] = [];
  const waitedKinds: string[] = [];

  const herdr = {
    installIntegration: async (kind: string) => {
      installedHooks.push(kind);
    },
    createTab: async (o: { label?: string }) => {
      const tabId = `tab-${createdTabs.length + 1}`;
      createdTabs.push(`${tabId}:${o.label}`);
      return { tabId, rootPaneId: `${tabId}-pane`, raw: {} };
    },
    closeTab: async (tabId: string) => {
      closedTabs.push(tabId);
    },
    notify: async () => {},
    startAgent: async (o: { name: string; kind: string }) => {
      if (o.kind === "claude") {
        return { status: "started", name: o.name, attempts: [o.name], trustAccepted: false, raw: {} };
      }
      // First start for codex needs interactive login/trust; verification start succeeds
      if (o.name.endsWith("-verify")) {
        return { status: "started", name: o.name, attempts: [o.name], trustAccepted: false, raw: {} };
      }
      return {
        status: "not_ready",
        name: o.name,
        attempts: [o.name],
        screen: "Please sign in to OpenAI Codex...",
        error: "agent_not_ready",
      };
    },
    getAgent: async (name: string) => ({ name, status: "unknown", raw: {} }),
  } as unknown as HerdrAdapter;

  const results = await loginHarnesses({
    herdr,
    workspaceId: "ws-main",
    cwd: "/repo",
    harnesses: ["claude", "codex", "claude"],
    log: () => {},
    waitForUser: async (_msg, kind) => {
      waitedKinds.push(kind);
    },
  });

  assert.deepEqual(installedHooks, ["claude", "codex"]);
  assert.deepEqual(waitedKinds, ["codex"]);
  assert.deepEqual(closedTabs, ["tab-1", "tab-2"]);
  assert.deepEqual(results, [
    { kind: "claude", status: "ready" },
    { kind: "codex", status: "signed_in" },
  ]);
});

test("console: runCoordinatedStampede opens Leader tab, receives approved plan marker, runs parallel workers, and integrates onto stampede/integration", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-console-e2e-"));
  try {
    const repoDir = join(tmp, "repo");
    const wtRoot = join(tmp, "worktrees");
    const stateDir = join(tmp, "state");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(wtRoot, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const gitExec = (cwd: string, args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

    gitExec(repoDir, ["init", "-b", "main"]);
    gitExec(repoDir, ["config", "user.email", "dev@stampede.local"]);
    gitExec(repoDir, ["config", "user.name", "Stampede Console E2E"]);
    writeFileSync(join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
    gitExec(repoDir, ["add", "."]);
    gitExec(repoDir, ["commit", "-m", "initial commit"]);

    const store = new Store(join(stateDir, "state.db"));
    const git = createGitAdapter();
    let capturedMarker = "";
    const wtByAgent = new Map<string, { path: string; taskId: string }>();

    const herdr = {
      integrationStatus: async () => "claude: installed\ncodex: installed\ngemini: installed\n",
      createTab: async () => ({ tabId: "tab-leader", rootPaneId: "pane-leader", raw: {} }),
      closeTab: async () => {},
      notify: async () => {},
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
        if (o.paneId !== "pane-leader") {
          const taskId = o.paneId.replace("ws-", "").replace(":p1", "");
          wtByAgent.set(o.name, { path: join(wtRoot, taskId), taskId });
        }
        return { status: "started", name: o.name, attempts: [o.name], trustAccepted: false, raw: {} };
      },
      getAgent: async (name: string) => ({ name, status: "idle", raw: {} }),
      prompt: async (name: string, text: string) => {
        if (name.startsWith("stampede-leader-")) {
          const m = /STAMPEDE_PLAN_[0-9a-f]+:/.exec(text);
          capturedMarker = m?.[0] ?? "";
          return { status: "idle", interactiveReady: true, name, raw: {} };
        }
        const info = wtByAgent.get(name)!;
        if (info.taskId === "auth-backend") {
          mkdirSync(join(info.path, "src/auth"), { recursive: true });
          writeFileSync(join(info.path, "src/auth/service.ts"), "export const auth = true;\n");
        } else {
          mkdirSync(join(info.path, "src/ui"), { recursive: true });
          writeFileSync(join(info.path, "src/ui/login.ts"), "export const loginView = true;\n");
        }
        gitExec(info.path, ["add", "."]);
        gitExec(info.path, ["commit", "-m", `feat: ${info.taskId}`]);
        return { status: "done", interactiveReady: true, name, raw: {} };
      },
      readAgent: async (name: string) => {
        if (name.startsWith("stampede-leader-")) {
          return `${capturedMarker} {"title":"Auth & Login","approvedByUser":true,"tasks":[{"id":"auth-backend","title":"Auth Backend","request":"Implement auth service","write_scope":["src/auth/**"],"preferred_harness":"codex"},{"id":"login-ui","title":"Login UI","request":"Implement login UI","write_scope":["src/ui/**"],"preferred_harness":"gemini"}]}`;
        }
        return `worker ${name} done`;
      },
    } as unknown as HerdrAdapter;

    const res = await runCoordinatedStampede(
      { store, herdr, git },
      {
        workspaceId: "ws-main",
        repo: repoDir,
        setup: { leader: "claude", workers: ["codex", "gemini"] },
        pollIntervalMs: 10,
        maxLeaderPolls: 5,
        log: () => {},
      },
    );

    assert.equal(res.plan.title, "Auth & Login");
    assert.equal(res.runResult.status, "verified");
    assert.equal(res.integrationResult.status, "integrated");
    assert.deepEqual(res.integrationResult.tasks.map((t) => t.taskId).sort(), ["auth-backend", "login-ui"]);

    const filesOnIntegration = gitExec(repoDir, ["ls-tree", "-r", "--name-only", "stampede/integration"]).split(/\r?\n/);
    assert.ok(filesOnIntegration.includes("src/auth/service.ts"));
    assert.ok(filesOnIntegration.includes("src/ui/login.ts"));
    store.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("console: installHerdrAppMod copies GPUI mod, merges keys.json shortcut, and updates palette entry", () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-herdr-app-"));
  try {
    const paletteDir = join(tmp, "frame", "palette");
    mkdirSync(paletteDir, { recursive: true });
    writeFileSync(
      join(paletteDir, "main.js"),
      `const NAMED = [\n  ["agent.next", {}, "Agent", "Next agent", ""],\n];\n`,
      "utf8",
    );
    writeFileSync(
      join(tmp, "keys.json"),
      JSON.stringify({ global: { "cmd-p": "mod.open:picker" } }, null, 2),
      "utf8",
    );

    const res = installHerdrAppMod({
      appHome: tmp,
      pluginRoot: process.cwd(),
      platform: "darwin",
    });

    assert.equal(res.keysUpdated, true);
    assert.equal(res.paletteUpdated, true);
    assert.equal(res.shortcut, "cmd-shift-s");

    // Re-running is idempotent
    const res2 = installHerdrAppMod({
      appHome: tmp,
      pluginRoot: process.cwd(),
      platform: "darwin",
    });
    assert.equal(res2.keysUpdated, false);
    assert.equal(res2.paletteUpdated, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

