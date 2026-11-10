import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./storage/store.js";
import { ClaudeHarnessAdapter } from "./adapters/claude.js";
import { CodexHarnessAdapter } from "./adapters/codex.js";
import {
  detectRateLimitSignal,
  computeBackoffCooldownMs,
  scanSkillDirs,
} from "./adapters/harnesses.js";
import { scheduleReady } from "./scheduler.js";
import { planTasks, runTasks } from "./coordinator.js";
import { classifyScope, type GitAdapter } from "./adapters/git.js";
import type { HerdrAdapter } from "./adapters/herdr.js";

const SHA_BASE = "0".repeat(40);
const SHA_OK = "a".repeat(40);

test("P5 skill discovery & capability adapters: only directories with SKILL.md count as installed", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "stampede-skills-"));
  try {
    mkdirSync(join(tmp, "valid-skill"), { recursive: true });
    writeFileSync(join(tmp, "valid-skill", "SKILL.md"), "# Valid Skill\n");
    mkdirSync(join(tmp, "incomplete-skill"), { recursive: true });
    writeFileSync(join(tmp, "incomplete-skill", "README.md"), "no SKILL.md here\n");

    assert.deepEqual(scanSkillDirs([tmp]), ["valid-skill"]);

    const claude = new ClaudeHarnessAdapter(
      async () => ({ code: 0, stdout: "claude 1.2.3\n", stderr: "" }),
      [tmp],
    );
    const codex = new CodexHarnessAdapter(
      async () => ({ code: 1, stdout: "", stderr: "not found" }),
      [tmp],
    );

    const claudeCap = await claude.capabilities();
    assert.equal(claudeCap.installed, true);
    assert.equal(claudeCap.ready, true);
    assert.equal(claudeCap.version, "claude 1.2.3");
    assert.deepEqual(claudeCap.installedSkills, ["valid-skill"]);

    const codexCap = await codex.capabilities();
    assert.equal(codexCap.installed, false);
    assert.equal(codexCap.ready, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P5 rate-limit detection and exponential backoff calculation", () => {
  assert.equal(detectRateLimitSignal("all good, tests passed"), undefined);

  const s1 = detectRateLimitSignal("Error 429: Rate limit reached. Retry after 45 seconds.");
  assert.ok(s1?.rateLimited);
  assert.equal(s1!.cooldownMs, 45_000);
  assert.equal(s1!.estimatedCapacity, "throttled");

  const s2 = detectRateLimitSignal("You've hit your usage limit. Try again in 15 minutes.");
  assert.ok(s2?.rateLimited);
  assert.equal(s2!.cooldownMs, 15 * 60_000);
  assert.equal(s2!.estimatedCapacity, "exhausted");

  assert.equal(computeBackoffCooldownMs(60_000, 0), 60_000);
  assert.equal(computeBackoffCooldownMs(60_000, 1), 120_000);
  assert.equal(computeBackoffCooldownMs(60_000, 2), 240_000);
});

test("P5 capability-first scheduling: never assigns a task to a harness lacking required_skills just to consume quota", () => {
  const store = new Store(":memory:");
  planTasks(
    store,
    [
      {
        id: "t-skill",
        request: "Use swift-testing skill",
        writeScope: ["src/**"],
        requiredSkills: ["swift-testing"],
        harness: "claude",
      },
    ],
    "claude",
  );

  // Put claude in rate-limit cooldown; codex is available with idle capacity but lacks 'swift-testing'
  const now = 1_000_000;
  store.recordHarnessRateLimit("claude", now + 60_000, "usage limit");

  const scheduled = scheduleReady(store, {
    now: () => now,
    availableHarnesses: ["claude", "codex"],
    allowAutoFallback: true,
    installedSkillsByHarness: {
      claude: ["swift-testing"],
      codex: [], // lacks swift-testing
    },
  });

  // Must wait rather than assigning to codex (which lacks required skill)
  assert.deepEqual(scheduled, []);
  assert.equal(store.getTask("t-skill")!.state, "ready");

  // Once codex has the skill installed (or claude cooldown expires), it becomes schedulable
  const scheduledWithSkill = scheduleReady(store, {
    now: () => now,
    availableHarnesses: ["claude", "codex"],
    allowAutoFallback: true,
    installedSkillsByHarness: {
      claude: ["swift-testing"],
      codex: ["swift-testing"],
    },
  });
  assert.equal(scheduledWithSkill.length, 1);
  assert.equal(scheduledWithSkill[0]!.harness, "codex");
  store.close();
});

test("P5 exit-gate 1 (automatic failover on rate-limit): task moves from rate-limited claude to permitted codex without losing state", async () => {
  const store = new Store(":memory:");
  planTasks(
    store,
    [{ id: "t-move", request: "Implement endpoint", writeScope: ["src/api/**"], harness: "claude" }],
    "claude",
  );

  const startedOn: string[] = [];
  const herdr = {
    integrationStatus: async () => "",
    createWorktree: async (o: { branch: string }) => ({
      workspaceId: `ws-${o.branch}`,
      rootPaneId: `ws-${o.branch}:p1`,
      path: `/wt/${o.branch.replace("stampede/", "")}`,
      branch: o.branch,
      raw: {},
    }),
    removeWorktree: async () => {},
    stopAgent: async () => {},
    startAgent: async (o: { name: string; kind: string }) => {
      startedOn.push(o.kind);
      return { status: "started", name: o.name, attempts: [o.name], trustAccepted: false, raw: {} };
    },
    getAgent: async (name: string) => ({ name, status: "idle", raw: {} }),
    prompt: async (name: string) => {
      if (startedOn.length === 1) {
        // First attempt on claude hits provider usage limit
        throw new Error("You've hit your usage limit. Try again in 10 minutes.");
      }
      return { status: "done", interactiveReady: true, name, raw: {} };
    },
    readAgent: async () => "You've hit your usage limit. Try again in 10 minutes.",
  } as unknown as HerdrAdapter;

  const git = {
    headSha: async (wt: string) => (wt.startsWith("/wt/") ? SHA_OK : SHA_BASE),
    currentBranch: async (wt: string) => `stampede/${wt.split("/").pop()}`,
    changedPaths: async () => [],
    changedPathsSince: async () => [{ path: "src/api/route.ts", status: "added" }],
    checkScope: (c: { path: string }[], s: string[]) => classifyScope(c.map((x) => x.path), s),
    verifyCommit: async () => ({ ok: true, sha: SHA_OK }),
  } as unknown as GitAdapter;

  const res = await runTasks(
    { store, herdr, git },
    {
      repo: "/repo",
      availableHarnesses: ["claude", "codex"],
      maxConcurrency: 1,
    },
  );

  assert.equal(res.status, "verified");
  assert.deepEqual(startedOn, ["claude", "codex"]);

  // Verify claude is recorded in cooldown and codex recorded a success
  const claudeHealth = store.getHarnessState("claude");
  assert.ok(claudeHealth.cooldown_until !== null && claudeHealth.cooldown_until > Date.now());
  assert.equal(claudeHealth.consecutive_rate_limits, 1);

  const codexHealth = store.getHarnessState("codex");
  assert.equal(codexHealth.success_count, 1);

  const finalTask = store.getTask("t-move")!;
  assert.equal(finalTask.state, "verified");
  assert.equal(finalTask.verified_commit, SHA_OK);
  assert.equal(finalTask.branch, "stampede/t-move-a2");
  store.close();
});

test("P5 exit-gate 2 (wait on cooldown + performance & reservedCapacity ranking): waits when all harnesses are cooling down, then resumes", async () => {
  const store = new Store(":memory:");
  planTasks(
    store,
    [{ id: "t-wait", request: "Wait for quota", writeScope: ["src/w/**"], harness: "claude" }],
    "claude",
  );

  let now = 5_000_000;
  store.recordHarnessRateLimit("claude", now + 120_000, "rate limit");
  store.recordHarnessRateLimit("codex", now + 60_000, "rate limit");

  const herdr = {} as unknown as HerdrAdapter;
  const git = {} as unknown as GitAdapter;

  // Both claude and codex are in cooldown: runTasks does not violate limits and returns waiting_cooldown
  const waitRes = await runTasks(
    { store, herdr, git },
    {
      repo: "/repo",
      availableHarnesses: ["claude", "codex"],
      now: () => now,
    },
  );
  assert.equal(waitRes.status, "waiting_cooldown");
  assert.deepEqual(waitRes.waitingTaskIds, ["t-wait"]);
  assert.equal(store.getTask("t-wait")!.state, "ready");
  assert.equal(store.getTask("t-wait")!.attempt, 0);

  // Advance clock by 61s: codex cooldown has expired, claude is still cooling down
  now += 61_000;
  // If codex has 1 cap and 1 reservedCapacity, it still waits
  assert.deepEqual(
    scheduleReady(store, {
      now: () => now,
      availableHarnesses: ["claude", "codex"],
      harnessCaps: { codex: 1 },
      reservedCapacity: { codex: 1 },
    }),
    [],
  );

  // Without reservedCapacity blocking codex, t-wait is scheduled onto codex
  const leased = scheduleReady(store, {
    now: () => now,
    availableHarnesses: ["claude", "codex"],
  });
  assert.equal(leased.length, 1);
  assert.equal(leased[0]!.harness, "codex");
  store.close();
});
