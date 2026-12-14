import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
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
  buildLeaderPrompt,
  resourceLockName,
  parseResourceRange,
  substituteResources,
  defaultLeaseScriptPath,
  defaultLeaseRoot,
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

test("console: validateLeaderPlan normalizes optional model, effort, and fallback fields", () => {
  const check = validateLeaderPlan({ approvedByUser: true, tasks: [{ request: "work", write_scope: ["src/**"], preferred_harness: "claude", model: " sonnet ", effort: "high", fallback: ["antigravity", "agy", "claude"] }] }, "claude");
  assert.equal(check.ok, true);
  if (check.ok) assert.deepEqual({ model: check.plan.tasks[0]!.model, effort: check.plan.tasks[0]!.effort, fallback: check.plan.tasks[0]!.fallback }, { model: "sonnet", effort: "high", fallback: ["agy"] });
  assert.equal(validateLeaderPlan({ approvedByUser: true, tasks: [{ request: "work", write_scope: ["src/**"], model: "bad model" }] }, "claude").ok, false);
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

function makeModSource(pluginRoot: string): string {
  const srcMod = join(pluginRoot, "herdr-app", "mods", "stampede");
  mkdirSync(join(srcMod, "lib", "nested"), { recursive: true });
  writeFileSync(join(srcMod, "mod.json"), `{"name":"stampede"}`, "utf8");
  writeFileSync(join(srcMod, "main.js"), "// main v1\n", "utf8");
  writeFileSync(join(srcMod, "lib", "plan.js"), "export const plan = 1;\n", "utf8");
  writeFileSync(join(srcMod, "lib", "plan.test.mjs"), "// test\n", "utf8");
  writeFileSync(join(srcMod, "lib", "nested", "util.js"), "export const u = 1;\n", "utf8");
  writeFileSync(join(srcMod, "root.test.mjs"), "// test\n", "utf8");
  return srcMod;
}

test("console: installHerdrAppMod copies the mod folder recursively, skips .test.mjs, and writes a manifest", () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-herdr-mod-sync-"));
  try {
    const pluginRoot = join(tmp, "plugin");
    const appHome = join(tmp, "app");
    makeModSource(pluginRoot);
    const destMod = join(appHome, "mods", "stampede");
    mkdirSync(destMod, { recursive: true });
    writeFileSync(join(destMod, "main.js"), "// main v0\n", "utf8");

    const res = installHerdrAppMod({ appHome, pluginRoot, platform: "linux" });
    assert.equal(res.modDir, destMod);
    assert.equal(res.shortcut, "ctrl-shift-s");

    assert.equal(readFileSync(join(destMod, "main.js"), "utf8"), "// main v1\n");
    assert.ok(existsSync(join(destMod, "mod.json")));
    assert.ok(existsSync(join(destMod, "lib", "plan.js")), "lib/ files are installed");
    assert.ok(existsSync(join(destMod, "lib", "nested", "util.js")), "nested lib/ files are installed");
    assert.equal(existsSync(join(destMod, "lib", "plan.test.mjs")), false, "test files are not installed");
    assert.equal(existsSync(join(destMod, "root.test.mjs")), false, "test files are not installed");

    const manifest = JSON.parse(readFileSync(join(destMod, ".stampede-install.json"), "utf8")) as { files: string[] };
    assert.deepEqual(manifest.files, ["lib/nested/util.js", "lib/plan.js", "main.js", "mod.json"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("console: installHerdrAppMod never deletes unlisted files and deletes nothing without a previous manifest", () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-herdr-mod-foreign-"));
  try {
    const pluginRoot = join(tmp, "plugin");
    const appHome = join(tmp, "app");
    makeModSource(pluginRoot);
    const destMod = join(appHome, "mods", "stampede");
    mkdirSync(join(destMod, "old-dir"), { recursive: true });
    // Files Herdr writes itself, plus leftovers from a pre-manifest install.
    writeFileSync(join(destMod, "gpui-kit.d.ts"), "// herdr types\n", "utf8");
    writeFileSync(join(destMod, "jsconfig.json"), "{}\n", "utf8");
    writeFileSync(join(destMod, "stale.js"), "// pre-manifest leftover\n", "utf8");
    writeFileSync(join(destMod, "old-dir", "gone.js"), "// pre-manifest leftover\n", "utf8");

    installHerdrAppMod({ appHome, pluginRoot, platform: "linux" });
    installHerdrAppMod({ appHome, pluginRoot, platform: "linux" });

    for (const rel of ["gpui-kit.d.ts", "jsconfig.json", "stale.js", join("old-dir", "gone.js")]) {
      assert.ok(existsSync(join(destMod, rel)), `${rel} survives reinstall`);
    }
    assert.equal(readFileSync(join(destMod, "gpui-kit.d.ts"), "utf8"), "// herdr types\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("console: installHerdrAppMod removes files dropped from the source and prunes emptied directories", () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-herdr-mod-stale-"));
  try {
    const pluginRoot = join(tmp, "plugin");
    const appHome = join(tmp, "app");
    const srcMod = makeModSource(pluginRoot);
    const destMod = join(appHome, "mods", "stampede");

    installHerdrAppMod({ appHome, pluginRoot, platform: "linux" });
    assert.ok(existsSync(join(destMod, "lib", "nested", "util.js")));
    writeFileSync(join(destMod, "gpui-kit.d.ts"), "// herdr types\n", "utf8");
    // A foreign file inside a directory that the installer also uses.
    writeFileSync(join(destMod, "lib", "notes.txt"), "user file\n", "utf8");

    rmSync(join(srcMod, "lib", "nested"), { recursive: true, force: true });
    rmSync(join(srcMod, "lib", "plan.js"));
    installHerdrAppMod({ appHome, pluginRoot, platform: "linux" });

    assert.equal(existsSync(join(destMod, "lib", "nested")), false, "emptied directory is pruned");
    assert.equal(existsSync(join(destMod, "lib", "plan.js")), false, "file removed from source is deleted");
    assert.ok(existsSync(join(destMod, "lib", "notes.txt")), "unlisted file in a shared directory survives");
    assert.ok(existsSync(join(destMod, "gpui-kit.d.ts")), "foreign file survives reinstall");
    assert.ok(existsSync(join(destMod, "main.js")));
    assert.equal(existsSync(join(destMod, "lib", "plan.test.mjs")), false, "test files are never installed");

    const manifest = JSON.parse(readFileSync(join(destMod, ".stampede-install.json"), "utf8")) as { files: string[] };
    assert.deepEqual(manifest.files, ["main.js", "mod.json"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("console: extractPlanMarker picks the last marker when transcript contains multiple rounds (round-1 then round-2)", () => {
  const marker = "STAMPEDE_PLAN_multi_round:";
  const round1 = {
    planId: "round-1",
    title: "Round 1 Auth",
    approvedByUser: true,
    tasks: [{ id: "auth-1", request: "Implement auth endpoints", write_scope: ["src/auth/**"] }],
  };
  const round2 = {
    planId: "round-2",
    title: "Round 2 Billing",
    approvedByUser: true,
    tasks: [{ id: "billing-1", request: "Implement billing endpoints", write_scope: ["src/billing/**"] }],
  };

  const transcript = [
    "Leader starts round 1 discussion...",
    `${marker} ${JSON.stringify(round1)}`,
    "Workers dispatched and completed round 1.",
    "Leader proposes round 2 after user approval...",
    `${marker} ${JSON.stringify(round2)}`,
    "End of terminal transcript",
  ].join("\n");

  const extracted = extractPlanMarker(transcript, marker);
  assert.ok(extracted, "Expected a plan marker to be extracted");

  // Documenting behavior:
  // extractPlanMarker searches backward from the end of the text (via lastIndexOf),
  // so when a transcript contains multiple real markers in order (round-1 then round-2),
  // it returns the LAST marker (round-2), not the first (round-1).
  const extractedObj = extracted as Record<string, unknown>;
  assert.equal(extractedObj.planId, "round-2");
  assert.equal(extractedObj.title, "Round 2 Billing");

  const validated = validateLeaderPlan(extracted, "claude");
  assert.equal(validated.ok, true);
  if (validated.ok) {
    assert.equal(validated.plan.title, "Round 2 Billing");
    assert.equal(validated.plan.tasks.length, 1);
    assert.equal(validated.plan.tasks[0]?.id, "billing-1");
  }
});

test("console: extractPlanMarker ignores instructional example marker from buildLeaderPrompt appearing with a real marker", () => {
    const marker = "STAMPEDE_PLAN_instructional_example:";
    const realPlan = {
      planId: "round-real",
      title: "Real User Plan",
      approvedByUser: true,
      tasks: [{ id: "task-real", request: "Do real feature work", write_scope: ["src/feature/**"] }],
    };
    const realMarker = `${marker} ${JSON.stringify(realPlan)}`;
    const promptWithExample = buildLeaderPrompt({ leader: "claude", workers: ["codex"], marker });

    // When the instructional example from buildLeaderPrompt appears in the same text
    // as a real marker (e.g. prompt instructions echoed after a real plan), the instructional
    // example must be ignored and extractPlanMarker must return the real marker.
    const transcript = `${realMarker}\n\n${promptWithExample}`;
    const extracted = extractPlanMarker(transcript, marker);

    assert.ok(extracted, "Expected a plan marker to be extracted");
    // If the instructional example were properly ignored, the real plan would be returned.
    // Currently, extractPlanMarker parses the unquoted example from buildLeaderPrompt and returns it.
    assert.equal(
      (extracted as Record<string, unknown>).planId,
      "round-real",
      "Should have returned round-real, but returned instructional example instead",
    );
    assert.notEqual(
      (extracted as Record<string, unknown>).title,
      "Short summary",
      "Instructional example title 'Short summary' was unexpectedly returned",
    );
});

test("console: extractPlanMarker returns null for only the instructional example marker", () => {
  const marker = "STAMPEDE_PLAN_only_example:";
  const prompt = buildLeaderPrompt({ leader: "claude", workers: ["codex"], marker });
  assert.equal(extractPlanMarker(prompt, marker), null);
});

test("console: extractPlanMarker returns real marker when prompt precedes it due to backward search order", () => {
  const marker = "STAMPEDE_PLAN_preceding_prompt:";
  const realPlan = {
    planId: "round-real",
    title: "Real User Plan",
    approvedByUser: true,
    tasks: [{ id: "task-real", request: "Real work", write_scope: ["src/feature/**"] }],
  };
  const realMarker = `${marker} ${JSON.stringify(realPlan)}`;
  const promptWithExample = buildLeaderPrompt({ leader: "claude", workers: ["codex"], marker });

  // When the prompt is at the top and realMarker is at the end, lastIndexOf finds realMarker first.
  const transcript = `${promptWithExample}\n\n${realMarker}`;
  const extracted = extractPlanMarker(transcript, marker);

  assert.ok(extracted);
  assert.equal((extracted as Record<string, unknown>).planId, "round-real");
});

test("console: buildLeaderPrompt instructs harness balance and generates neutral example harness and fallback", () => {
  const marker = "STAMPEDE_PLAN_test_balance:";

  // 1. Leader claude, workers [claude, codex] -> example harness codex, fallback claude
  const promptMulti = buildLeaderPrompt({ leader: "claude", workers: ["claude", "codex"], marker });
  assert.match(
    promptMulti,
    /Assign harnesses by fit and spread the work across them; do not favour your own harness, and give a one-line reason for each assignment\./,
  );
  const lineMulti = promptMulti.split("\n").find((l) => l.startsWith(marker));
  assert.ok(lineMulti, "Prompt should contain the format example line");
  const planMulti = JSON.parse(lineMulti.slice(marker.length).trim());
  assert.equal(planMulti.planId, "EXAMPLE");
  assert.equal(planMulti.tasks[0]?.preferred_harness, "codex");
  assert.deepEqual(planMulti.tasks[0]?.fallback, ["claude"]);
  assert.equal("model" in planMulti.tasks[0]!, false, "Example task must not include model");

  // 2. Workers [codex] -> codex with no fallback
  const promptSingle = buildLeaderPrompt({ leader: "claude", workers: ["codex"], marker });
  const lineSingle = promptSingle.split("\n").find((l) => l.startsWith(marker));
  assert.ok(lineSingle, "Prompt should contain the format example line");
  const planSingle = JSON.parse(lineSingle.slice(marker.length).trim());
  assert.equal(planSingle.tasks[0]?.preferred_harness, "codex");
  assert.equal("fallback" in planSingle.tasks[0]!, false, "Example task must not include fallback when no other worker");
  assert.equal("model" in planSingle.tasks[0]!, false, "Example task must not include model");

  // 3. Workers [claude] with leader claude -> first worker (claude) with no fallback
  const promptAllLeader = buildLeaderPrompt({ leader: "claude", workers: ["claude"], marker });
  const lineAllLeader = promptAllLeader.split("\n").find((l) => l.startsWith(marker));
  assert.ok(lineAllLeader);
  const planAllLeader = JSON.parse(lineAllLeader.slice(marker.length).trim());
  assert.equal(planAllLeader.tasks[0]?.preferred_harness, "claude");
  assert.equal("fallback" in planAllLeader.tasks[0]!, false);
  assert.equal("model" in planAllLeader.tasks[0]!, false);
});

test("console: validateLeaderPlan and extractPlanMarker accept a marker without a planId", () => {
  const marker = "STAMPEDE_PLAN_no_plan_id:";
  const planWithoutId = {
    title: "Plan Without PlanId",
    approvedByUser: true,
    tasks: [
      {
        id: "task-noid",
        request: "Perform task without planId",
        write_scope: ["src/lib/**"],
      },
    ],
  };

  const text = `Output: ${marker} ${JSON.stringify(planWithoutId)}`;
  const extracted = extractPlanMarker(text, marker);
  assert.ok(extracted);
  assert.equal((extracted as Record<string, unknown>).planId, undefined);

  // validateLeaderPlan does not require planId; it succeeds and returns the plan
  const validated = validateLeaderPlan(extracted, "claude");
  assert.equal(validated.ok, true);
  if (validated.ok) {
    assert.equal(validated.plan.title, "Plan Without PlanId");
    assert.equal(validated.plan.tasks.length, 1);
    assert.equal(validated.plan.tasks[0]?.id, "task-noid");
    assert.deepEqual(validated.plan.tasks[0]?.writeScope, ["src/lib/**"]);
  }

  // Also verify that a payload with neither planId nor title still validates, defaulting title
  const minimalPlan = {
    approvedByUser: true,
    tasks: [{ id: "task-min", request: "Minimal task", write_scope: ["src/**"] }],
  };
  const validatedMin = validateLeaderPlan(minimalPlan, "claude");
  assert.equal(validatedMin.ok, true);
  if (validatedMin.ok) {
    assert.equal(validatedMin.plan.title, "Stampede Plan");
  }
});

test("console: extractPlanMarker and validateLeaderPlan handle reused planId across two markers", () => {
  const marker = "STAMPEDE_PLAN_reused_id:";
  const initial = {
    planId: "round-1",
    title: "Initial Draft of Round 1",
    approvedByUser: true,
    tasks: [{ id: "task-v1", request: "First iteration", write_scope: ["src/v1/**"] }],
  };
  const revised = {
    planId: "round-1", // Reused planId across multiple markers
    title: "Revised Version of Round 1",
    approvedByUser: true,
    tasks: [{ id: "task-v2", request: "Second iteration", write_scope: ["src/v2/**"] }],
  };

  const transcript = [
    `${marker} ${JSON.stringify(initial)}`,
    "User requested revisions to tasks in round 1...",
    `${marker} ${JSON.stringify(revised)}`,
  ].join("\n");

  const extracted = extractPlanMarker(transcript, marker);
  assert.ok(extracted);
  // extractPlanMarker returns the latest marker emitted in the transcript
  assert.equal((extracted as Record<string, unknown>).planId, "round-1");
  assert.equal((extracted as Record<string, unknown>).title, "Revised Version of Round 1");

  // validateLeaderPlan validates each plan independently; neither is rejected for planId reuse
  const validationInitial = validateLeaderPlan(initial, "claude");
  const validationRevised = validateLeaderPlan(extracted, "claude");
  assert.equal(validationInitial.ok, true);
  assert.equal(validationRevised.ok, true);
});

test("console: extractPlanMarker recovers plan marker wrapped by terminal line breaks in the middle of JSON", () => {
  const marker = "STAMPEDE_PLAN_terminal_wrap:";
  // Simulate terminal column wrapping breaking keys, values, and tokens across lines
  const wrappedTranscript = [
    "Some terminal output before marker",
    `${marker} {"planId":"round-wrap",`,
    `"title":"Refact`,
    `or Authentication Flow",`,
    `"approvedByUser":true,`,
    `"tasks":[{"id":"auth-`,
    `worker","request":"Split login controller and verify `,
    `session handling in isolated worktree",`,
    `"write_scope":["src/`,
    `auth/**"],"preferred_harness":"codex"}]}`,
    "Some terminal output after marker",
  ].join("\n");

  const extracted = extractPlanMarker(wrappedTranscript, marker);
  assert.ok(extracted, "extractPlanMarker should recover wrapped JSON");

  const obj = extracted as Record<string, unknown>;
  assert.equal(obj.planId, "round-wrap");
  assert.equal(obj.title, "Refactor Authentication Flow");

  const validated = validateLeaderPlan(extracted, "claude");
  assert.equal(validated.ok, true);
  if (validated.ok) {
    assert.equal(validated.plan.tasks.length, 1);
    assert.equal(validated.plan.tasks[0]?.id, "auth-worker");
    assert.deepEqual(validated.plan.tasks[0]?.writeScope, ["src/auth/**"]);
    assert.equal(validated.plan.tasks[0]?.harness, "codex");
    assert.ok(validated.plan.tasks[0]?.request.includes("Split login controller"));
  }
});

test("console: extractor handles wrapped escaped quotes in a request", { todo: "Current TS extractor returns null when hard wrapping intersects JSON backslash-escaped quotes" }, () => {
  const marker = "STAMPEDE_PLAN_escaped_quotes:";
  const json = JSON.stringify({
    planId: "round-quotes",
    title: "Quoted request",
    approvedByUser: true,
    tasks: [{ id: "quoted", request: 'Implement the "safe" parser and keep it robust across wrapped lines', write_scope: ["src/parser/**"] }],
  });
  assert.ok(json.includes('\\"'), "fixture JSON must contain backslash-escaped quotes");
  const wrapped = `${marker} ${json}`
    .replace(/(.{1,75})/g, "$1\n");
  const extracted = extractPlanMarker(wrapped, marker);
  assert.ok(extracted);
  const obj = extracted as { tasks: { request: string }[] };
  assert.equal(obj.tasks[0]?.request, 'Implement the "safe" parser and keep it robust across wrapped lines');
});

test("console: resourceLockName sanitizes non-alphanumeric chars and cuts to 100 chars", () => {
  assert.equal(
    resourceLockName("simulator", "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E"),
    "simulator-14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E",
  );
  assert.equal(resourceLockName("port", "3001"), "port-3001");
  assert.equal(resourceLockName("device/name", "foo:bar@123"), "device_name-foo_bar_123");
  const longVal = "a".repeat(120);
  const lock = resourceLockName("res", longVal);
  assert.equal(lock.length, 100);
  assert.equal(lock, `res-${"a".repeat(96)}`);
});

test("console: substituteResources replaces placeholders and throws on unknown resource listing known names", () => {
  const resources = {
    simulator: "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E",
    port: "3001",
  };
  const text = "Run tests on {{resource:simulator}} with port {{resource:port}}";
  assert.equal(
    substituteResources(text, resources),
    "Run tests on 14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E with port 3001",
  );

  assert.throws(
    () => substituteResources("Run on {{resource:unknown_dev}}", resources),
    /Unknown resource "unknown_dev" in placeholder\. Known resources: simulator, port\./,
  );

  assert.throws(
    () => substituteResources("Run on {{resource:dev}}", {}),
    /Unknown resource "dev" in placeholder\. Known resources: none\./,
  );
});

test("console: validateLeaderPlan handles valid resources and placeholder substitution", () => {
  const plan = {
    title: "Test Plan with {{resource:simulator}}",
    approvedByUser: true,
    resources: {
      simulator: "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E",
      port: "3001",
    },
    tasks: [
      {
        id: "t1",
        title: "Simulator Task ({{resource:simulator}})",
        request: "Boot {{resource:simulator}} and listen on port {{resource:port}}",
        write_scope: ["src/**"],
      },
    ],
  };

  const res = validateLeaderPlan(plan, "claude");
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.plan.resources, {
      simulator: "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E",
      port: "3001",
    });
    assert.equal(res.plan.title, "Test Plan with 14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E");
    const task = res.plan.tasks[0]!;
    assert.equal(task.title, "Simulator Task (14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E)");
    assert.ok(task.request.includes("Boot 14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E and listen on port 3001"));
    assert.ok(
      task.request.includes(
        "Resources for this run (use only these; never another run's or project's): simulator=14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E, port=3001",
      ),
    );
    assert.ok(
      task.request.includes(
        "Run every command that uses one under its host-wide lock: sh",
      ),
    );
  }
});

test("console: validateLeaderPlan errors on unknown resource placeholder", () => {
  const plan = {
    title: "Unknown Resource Plan",
    approvedByUser: true,
    resources: {
      simulator: "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E",
    },
    tasks: [
      {
        id: "t1",
        request: "Boot {{resource:unknown_device}}",
        write_scope: ["src/**"],
      },
    ],
  };

  const res = validateLeaderPlan(plan, "claude");
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.match(res.error, /Unknown resource "unknown_device" in placeholder\. Known resources: simulator\./);
  }
});

test("console: validateLeaderPlan without resources leaves output unchanged", () => {
  const plan = {
    title: "No Resources Plan",
    approvedByUser: true,
    tasks: [
      {
        id: "t1",
        title: "Clean task",
        request: "Simple request without resources",
        write_scope: ["src/**"],
      },
    ],
  };

  const res = validateLeaderPlan(plan, "claude");
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.plan.resources, undefined);
    assert.equal(res.plan.tasks[0]?.request, "Simple request without resources");
  }
});

test("console: validateLeaderPlan lock line uses simulator-<UDID> and lease script path", () => {
  const udid = "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E";
  const plan = {
    title: "Simulator Test",
    approvedByUser: true,
    resources: {
      simulator: udid,
    },
    tasks: [
      {
        id: "t-sim",
        request: "Run simulator tests",
        write_scope: ["test/**"],
      },
    ],
  };

  const oldEnv = process.env.STAMPEDE_LEASE_ROOT;
  try {
    delete process.env.STAMPEDE_LEASE_ROOT;
    const res = validateLeaderPlan(plan, "claude");
    assert.equal(res.ok, true);
    if (res.ok) {
      const req = res.plan.tasks[0]?.request ?? "";
      assert.ok(req.includes(`Resources for this run (use only these; never another run's or project's): simulator=${udid}`));
      assert.ok(req.includes(`simulator-${udid}`));
      assert.ok(req.includes(`--root ~/.herdr/leases simulator-${udid} -- <command>`));
      assert.ok(req.includes("Sandboxed harnesses need write access to ~/.herdr/leases."));
      assert.ok(req.includes(defaultLeaseScriptPath()));
    }

    // Custom STAMPEDE_LEASE_ROOT
    process.env.STAMPEDE_LEASE_ROOT = "/custom/lease/root";
    const resCustom = validateLeaderPlan(plan, "claude");
    assert.equal(resCustom.ok, true);
    if (resCustom.ok) {
      const req = resCustom.plan.tasks[0]?.request ?? "";
      assert.ok(req.includes(`--root /custom/lease/root simulator-${udid} -- <command>`));
      assert.ok(req.includes("Sandboxed harnesses need write access to /custom/lease/root."));
    }
  } finally {
    if (oldEnv !== undefined) {
      process.env.STAMPEDE_LEASE_ROOT = oldEnv;
    } else {
      delete process.env.STAMPEDE_LEASE_ROOT;
    }
  }
});

test("console: validateLeaderPlan rejects invalid resource names and values", () => {
  const base = {
    approvedByUser: true,
    tasks: [{ id: "t1", request: "work", write_scope: ["src/**"] }],
  };

  // Bad name (starts with digit)
  assert.equal(
    validateLeaderPlan({ ...base, resources: { "1bad": "val" } }, "claude").ok,
    false,
  );
  // Bad name (invalid character)
  assert.equal(
    validateLeaderPlan({ ...base, resources: { "bad@name": "val" } }, "claude").ok,
    false,
  );
  // Bad name (too long > 40)
  assert.equal(
    validateLeaderPlan({ ...base, resources: { ["a".repeat(41)]: "val" } }, "claude").ok,
    false,
  );
  // Bad value (empty string)
  assert.equal(
    validateLeaderPlan({ ...base, resources: { sim: "" } }, "claude").ok,
    false,
  );
  // Bad value (too long > 200)
  assert.equal(
    validateLeaderPlan({ ...base, resources: { sim: "x".repeat(201) } }, "claude").ok,
    false,
  );
  // Bad value (contains newline)
  assert.equal(
    validateLeaderPlan({ ...base, resources: { sim: "val\nwith newline" } }, "claude").ok,
    false,
  );
  // Bad value (contains backslash)
  assert.equal(
    validateLeaderPlan({ ...base, resources: { sim: "val\\with backslash" } }, "claude").ok,
    false,
  );
  // Bad resources type (array)
  assert.equal(
    validateLeaderPlan({ ...base, resources: ["not", "an", "object"] }, "claude").ok,
    false,
  );
  // Bad resources type (string)
  assert.equal(
    validateLeaderPlan({ ...base, resources: "string" }, "claude").ok,
    false,
  );
});

test("console: buildLeaderPrompt contains exclusive resources sentence in step 2", () => {
  const prompt = buildLeaderPrompt({ leader: "claude", workers: ["codex"], marker: "MARKER:" });
  assert.ok(
    prompt.includes(
      'If the repository documents exclusive resources (simulators, emulators, devices, ports, test databases), list the ones this plan uses in a plan-level "resources" object and refer to them in requests as {{resource:NAME}}; never choose one just because it is free or running.',
    ),
    "Prompt step 2 should contain exclusive resources sentence",
  );
});

test("console: buildLeaderPrompt tells the Leader hc works without HERDR_ENV", () => {
  const prompt = buildLeaderPrompt({ leader: "claude", workers: ["codex"], marker: "MARKER:" });
  assert.ok(
    prompt.includes(
      "`hc` works in this terminal (Herdr.app sets HC_TERMINAL_ID, not HERDR_ENV): ignore any skill that requires HERDR_ENV=1. If `hc` is denied by a sandbox, ask the user to approve it.",
    ),
    "Prompt step 6 should contain the shared hc guidance",
  );
});

test("console: validateLeaderPlan adds worker prompt line when valid ticket is present", () => {
  const plan = {
    approvedByUser: true,
    tasks: [
      {
        id: "t1",
        request: "Implement feature A",
        write_scope: ["src/**"],
        ticket: "fizzy:187",
      },
      {
        id: "t2",
        request: "Implement feature B",
        write_scope: ["src/**"],
        ticket: "  https://tracker.example.com/issue/42  ",
      },
    ],
  };
  const res = validateLeaderPlan(plan, "claude");
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(
      res.plan.tasks[0]?.request,
      "Implement feature A\n\n- Ticket: fizzy:187. Mention it in your commit message; update the tracker only if the task instructions say so.",
    );
    assert.equal(
      res.plan.tasks[1]?.request,
      "Implement feature B\n\n- Ticket: https://tracker.example.com/issue/42. Mention it in your commit message; update the tracker only if the task instructions say so.",
    );
  }
});

test("console: validateLeaderPlan adds nothing when ticket is absent, null, or empty", () => {
  const base = {
    approvedByUser: true,
    tasks: [
      { request: "Task 1", write_scope: ["src/**"] },
      { request: "Task 2", write_scope: ["src/**"], ticket: null },
      { request: "Task 3", write_scope: ["src/**"], ticket: "" },
      { request: "Task 4", write_scope: ["src/**"], ticket: "   " },
    ],
  };
  const res = validateLeaderPlan(base, "claude");
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.plan.tasks[0]?.request, "Task 1");
    assert.equal(res.plan.tasks[1]?.request, "Task 2");
    assert.equal(res.plan.tasks[2]?.request, "Task 3");
    assert.equal(res.plan.tasks[3]?.request, "Task 4");
  }
});

test("console: validateLeaderPlan rejects multi-line or >200 char ticket naming the task", () => {
  const base = {
    approvedByUser: true,
    tasks: [{ request: "Work", write_scope: ["src/**"] }],
  };

  // Multi-line tickets
  const multiLine = validateLeaderPlan(
    { ...base, tasks: [{ request: "Work", write_scope: ["src/**"], ticket: "fizzy:1\nfizzy:2" }] },
    "claude",
  );
  assert.equal(multiLine.ok, false);
  if (!multiLine.ok) {
    assert.match(multiLine.error, /tasks\[0\]/);
  }

  const crlf = validateLeaderPlan(
    { ...base, tasks: [{ request: "Work", write_scope: ["src/**"], ticket: "fizzy:1\r\nfizzy:2" }] },
    "claude",
  );
  assert.equal(crlf.ok, false);
  if (!crlf.ok) {
    assert.match(crlf.error, /tasks\[0\]/);
  }

  // >200 chars after trimming
  const tooLong = validateLeaderPlan(
    { ...base, tasks: [{ request: "Work", write_scope: ["src/**"], ticket: "a".repeat(201) }] },
    "claude",
  );
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) {
    assert.match(tooLong.error, /tasks\[0\]/);
  }

  // Exactly 200 chars is valid
  const exact200 = validateLeaderPlan(
    { ...base, tasks: [{ request: "Work", write_scope: ["src/**"], ticket: "a".repeat(200) }] },
    "claude",
  );
  assert.equal(exact200.ok, true);
  if (exact200.ok) {
    assert.ok(exact200.plan.tasks[0]?.request.includes(`- Ticket: ${"a".repeat(200)}.`));
  }

  // 200 chars with surrounding whitespace is trimmed and valid
  const trimmed200 = validateLeaderPlan(
    { ...base, tasks: [{ request: "Work", write_scope: ["src/**"], ticket: `  ${"b".repeat(200)}  ` }] },
    "claude",
  );
  assert.equal(trimmed200.ok, true);
  if (trimmed200.ok) {
    assert.ok(trimmed200.plan.tasks[0]?.request.includes(`- Ticket: ${"b".repeat(200)}.`));
  }

  // Multi-task error naming the second task
  const secondTaskBad = validateLeaderPlan(
    {
      approvedByUser: true,
      tasks: [
        { request: "Task 1", write_scope: ["src/**"], ticket: "fizzy:1" },
        { request: "Task 2", write_scope: ["src/**"], ticket: "line1\nline2" },
      ],
    },
    "claude",
  );
  assert.equal(secondTaskBad.ok, false);
  if (!secondTaskBad.ok) {
    assert.match(secondTaskBad.error, /tasks\[1\]/);
  }

  // Non-string ticket
  const nonString = validateLeaderPlan(
    { ...base, tasks: [{ request: "Work", write_scope: ["src/**"], ticket: 12345 }] },
    "claude",
  );
  assert.equal(nonString.ok, false);
  if (!nonString.ok) {
    assert.match(nonString.error, /tasks\[0\]/);
  }
});

test("console: buildLeaderPrompt contains ticket guidance in step 3 and updated step 6", () => {
  const prompt = buildLeaderPrompt({ leader: "claude", workers: ["codex"], marker: "MARKER:" });
  assert.ok(
    prompt.includes(
      'Tasks may set "ticket" (a card or issue reference, e.g. "fizzy:187" or a URL); if the repository documents an issue tracker, give each task its ticket and update the tracker when a round is dispatched and when it is merged.',
    ),
    "Prompt step 3 should contain shared ticket sentence",
  );
  assert.ok(
    prompt.includes("verify its git commits or diffs"),
    "Prompt step 6 should verify its git commits or diffs",
  );
  assert.ok(
    !prompt.includes("verify its tickets, git commits, or diffs"),
    "Prompt step 6 should no longer mention verify its tickets",
  );
});





test("console: validateLeaderPlan validates task needs and defers placeholders for tasks with needs", () => {
  const base = {
    approvedByUser: true,
    resources: { sim: "SIM-1", port: "4000" },
    tasks: [{ id: "a", title: "On {{resource:sim}}", request: "Use {{resource:sim}}", write_scope: ["src/a/**"] }],
  };
  const withNeeds = (needs: unknown) =>
    validateLeaderPlan({ ...base, tasks: [{ ...base.tasks[0], needs }] }, "claude");

  const ok = withNeeds(["sim"]);
  assert.ok(ok.ok);
  if (ok.ok) {
    const t = ok.plan.tasks[0]!;
    assert.deepEqual(t.needs, ["sim"]);
    assert.deepEqual(t.resources, { sim: "SIM-1", port: "4000" });
    // Unresolved until the task is scheduled; no Resources/lease lines yet
    assert.equal(t.title, "On {{resource:sim}}");
    assert.equal(t.request, "Use {{resource:sim}}");
  }

  const dup = withNeeds(["sim", "sim"]);
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.match(dup.error, /tasks\[0\]\.needs lists resource "sim" more than once/);

  const unknown = withNeeds(["gpu"]);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.error, /unknown resource "gpu"\. Known resources: sim, port\./);

  const noResources = validateLeaderPlan(
    { approvedByUser: true, tasks: [{ request: "x", write_scope: ["src/a/**"], needs: ["sim"] }] },
    "claude",
  );
  assert.equal(noResources.ok, false);
  if (!noResources.ok) assert.match(noResources.error, /Known resources: none/);

  for (const bad of ["sim", [1], [""], { sim: true }]) {
    const r = withNeeds(bad);
    assert.equal(r.ok, false, `needs ${JSON.stringify(bad)} must be rejected`);
    if (!r.ok) assert.match(r.error, /needs must be an array of plan resource names/);
  }

  // A task with needs still has every placeholder checked at validation
  const badRef = validateLeaderPlan(
    { ...base, tasks: [{ request: "Use {{resource:nope}}", write_scope: ["src/a/**"], needs: ["sim"] }] },
    "claude",
  );
  assert.equal(badRef.ok, false);
  if (!badRef.ok) assert.match(badRef.error, /Unknown resource "nope"/);
});

test("console: plans without needs are substituted at validation exactly as before", () => {
  const res = validateLeaderPlan(
    {
      approvedByUser: true,
      resources: { sim: "SIM-1" },
      tasks: [{ title: "On {{resource:sim}}", request: "Boot {{resource:sim}}", write_scope: ["src/a/**"] }],
    },
    "claude",
  );
  assert.ok(res.ok);
  if (!res.ok) return;
  const t = res.plan.tasks[0]!;
  assert.equal(t.title, "On SIM-1");
  assert.match(t.request, /^Boot SIM-1\n\nResources for this run[^\n]*: sim=SIM-1\n[^\n]* sim-SIM-1 -- <command>/);
  assert.equal(t.needs, undefined);
  assert.equal(t.resources, undefined);
});

test("console: parseResourceRange expands A-B ranges of at most 64 values", () => {
  assert.deepEqual(parseResourceRange("3001-3003"), ["3001", "3002", "3003"]);
  assert.deepEqual(parseResourceRange("7-7"), ["7"]);
  assert.equal(parseResourceRange("1-64")!.length, 64);
  assert.deepEqual(parseResourceRange("-1-1"), ["-1", "0", "1"]);
  assert.equal(parseResourceRange("SIM-1"), null);
  assert.equal(parseResourceRange("3001"), null);
  assert.throws(() => parseResourceRange("5-3"), /greater than end/);
  assert.throws(() => parseResourceRange("1-65"), /at most 64/);
});

test("console: range syntax and range placeholders are validated", () => {
  const plan = (resources: Record<string, string>, task: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    validateLeaderPlan(
      { approvedByUser: true, resources, ...extra, tasks: [{ request: "x", write_scope: ["src/a/**"], ...task }] },
      "claude",
    );
  const tooBig = plan({ port: "1-100" }, {});
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.match(tooBig.error, /Resource "port" value "1-100" is an invalid range: range has 100 values \(at most 64\)/);
  const reversed = plan({ port: "9-3" }, {});
  assert.equal(reversed.ok, false);
  if (!reversed.ok) assert.match(reversed.error, /greater than end/);

  const req = plan({ port: "3001-3004" }, { request: "Listen on {{resource:port}}" });
  assert.equal(req.ok, false);
  if (!req.ok) assert.match(req.error, /tasks\[0\]: Resource "port" is a range \(3001-3004\); a task must list it in "needs"/);
  assert.equal(plan({ port: "3001-3004" }, { title: "On {{resource:port}}" }).ok, false);
  const planTitle = plan({ port: "3001-3004" }, { needs: ["port"] }, { title: "Ports {{resource:port}}" });
  assert.equal(planTitle.ok, false);
  if (!planTitle.ok) assert.match(planTitle.error, /is a range/);

  // Listing it in needs makes the reference valid; the value is assigned at launch
  const ok = plan({ port: "3001-3004" }, { request: "Listen on {{resource:port}}", needs: ["port"] });
  assert.ok(ok.ok);
  if (ok.ok) assert.equal(ok.plan.tasks[0]!.request, "Listen on {{resource:port}}");
});

test("console: buildLeaderPrompt lists needs among optional task fields", () => {
  const prompt = buildLeaderPrompt({ leader: "claude", workers: ["claude", "codex"], marker: "STAMPEDE_PLAN:" });
  assert.match(prompt, /Tasks may optionally include [^\n]*`needs` \(an array of plan resource names/);
  assert.match(prompt, /"A-B" is a range of at most 64 integers/);
});
