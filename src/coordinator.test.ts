import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "./storage/store.js";
import { planTask, runTask, runTasks, statusView, buildPrompt, policyFor } from "./coordinator.js";
import { HerdrError, type HerdrAdapter } from "./adapters/herdr.js";
import type { GitAdapter } from "./adapters/git.js";
import { classifyScope } from "./adapters/git.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SHA = "a".repeat(40);

function fakes(over: { herdr?: Record<string, unknown>; git?: Record<string, unknown> } = {}) {
  const calls: string[] = [];
  const createArgs: Record<string, unknown>[] = [];
  const herdr = {
    integrationStatus: async () => "codex: outdated (v8 < v10) (/x)\n",
    createWorktree: async (o: Record<string, unknown>) => {
      calls.push("create");
      createArgs.push(o);
      return { workspaceId: "wX", rootPaneId: "wX:p1", path: "/wt", branch: "b", raw: {} };
    },
    removeWorktree: async () => { calls.push("remove"); },
    startAgent: async (o: { name: string }) => ({ status: "started", name: o.name, attempts: [o.name], trustAccepted: true, raw: {} }),
    getAgent: async (name: string) => ({ name, status: "idle", raw: {} }),
    prompt: async () => { calls.push("prompt"); return { status: "done", interactiveReady: true, name: "n", raw: {} }; },
    readAgent: async () => "all done",
    ...over.herdr,
  } as unknown as HerdrAdapter;
  const git = {
    headSha: async (wt: string) => (wt === "/wt" ? SHA : "b".repeat(40)),
    currentBranch: async () => "stampede/t1",
    changedPaths: async () => [],
    changedPathsSince: async () => [{ path: "src/a.ts", status: "added" }],
    checkScope: (c: { path: string }[], s: string[]) => classifyScope(c.map((x) => x.path), s),
    verifyCommit: async () => { calls.push("verify"); return { ok: true, sha: SHA }; },
    ...over.git,
  } as unknown as GitAdapter;
  return { herdr, git, calls, createArgs };
}

function setup(over?: Parameters<typeof fakes>[0]) {
  const store = new Store(":memory:");
  const f = fakes(over);
  planTask(store, { request: "add a", writeScope: ["src/**"], id: "t1" }, "codex");
  return { store, ...f };
}

test("coordinator: plan model fields reach contract and agent start args", async () => {
  let startOptions: Record<string, unknown> | undefined;
  const dir = mkdtempSync(join(tmpdir(), "stampede-coordinator-"));
  const path = join(dir, "state.db");
  let store = new Store(path);
  const f = fakes({ herdr: { startAgent: async (o: Record<string, unknown>) => { startOptions = o; return { status: "started", name: o.name, attempts: [String(o.name)], trustAccepted: true, raw: {} }; } } });
  const c = planTask(store, { request: "work", writeScope: ["src/**"], id: "model-task", harness: "codex", model: "gpt-5", effort: "high", fallback: ["antigravity", "agy"] }, "codex");
  assert.deepEqual(c.fallback_harnesses, ["agy"]);
  store.close();
  store = new Store(path);
  await runTask({ store, herdr: f.herdr, git: f.git }, "model-task", { repo: "/repo" });
  assert.deepEqual(startOptions?.agentArgs, ["-m", "gpt-5", "-c", "model_reasoning_effort=high"]);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("coordinator: rate-limit requeue prioritizes that task's fallback order", async () => {
  const store = new Store(":memory:");
  planTask(store, { request: "work", writeScope: ["src/**"], id: "fallback-task", harness: "claude", model: "sonnet", fallback: ["codex", "agy"] }, "claude");
  const started: Record<string, unknown>[] = [];
  let prompted = 0;
  const f = fakes({ herdr: {
    startAgent: async (o: Record<string, unknown>) => { started.push(o); return { status: "started", name: String(o.name), attempts: [String(o.name)], trustAccepted: true, raw: {} }; },
    prompt: async () => { prompted++; if (prompted === 1) throw new Error("usage limit reached"); return { status: "done", interactiveReady: true, name: "n", raw: {} }; },
  } });
  await runTasks({ store, herdr: f.herdr, git: f.git }, {
    repo: "/repo", availableHarnesses: ["claude", "codex", "agy"], preferredHarnesses: ["agy", "codex"],
    maxConcurrency: 1, maxAttempts: 2,
  });
  assert.equal(started.length, 2);
  assert.deepEqual(started[0]!.agentArgs, ["--model", "sonnet"]);
  assert.equal(started[1]!.kind, "codex");
  assert.deepEqual(started[1]!.agentArgs, []);
  store.close();
});

test("coordinator: later ready task uses its own fallback order", async () => {
  const store = new Store(":memory:");
  planTask(store, { request: "A", writeScope: ["src/**"], id: "task-a", harness: "claude", fallback: ["codex"], requiredSkills: ["special-skill"] }, "claude");
  planTask(store, { request: "B", writeScope: ["src/**"], id: "task-b", harness: "agy", fallback: ["claude"] }, "agy");
  store.recordHarnessRateLimit("claude", Date.now() + 60_000, "cooldown");
  const started: Record<string, unknown>[] = [];
  const f = fakes({ herdr: {
    startAgent: async (o: Record<string, unknown>) => { started.push(o); return { status: "started", name: String(o.name), attempts: [String(o.name)], trustAccepted: true, raw: {} }; },
  } });
  await runTasks({ store, herdr: f.herdr, git: f.git }, {
    repo: "/repo", availableHarnesses: ["claude", "agy"], installedSkillsByHarness: { agy: [] }, maxConcurrency: 1,
  });
  assert.equal(started.length, 1);
  assert.ok(String(started[0]!.name).startsWith("st-task-b-"));
  assert.equal(started[0]!.kind, "agy");
  store.close();
});

test("coordinator: task's own fallback order still applies", async () => {
  const store = new Store(":memory:");
  planTask(store, { request: "A", writeScope: ["src/**"], id: "task-a", harness: "claude", fallback: ["codex"] }, "claude");
  planTask(store, { request: "B", writeScope: ["src/**"], id: "task-b", harness: "agy" }, "agy");
  store.recordHarnessRateLimit("claude", Date.now() + 60_000, "cooldown");
  const started: Record<string, unknown>[] = [];
  const f = fakes({ herdr: {
    startAgent: async (o: Record<string, unknown>) => { started.push(o); return { status: "started", name: String(o.name), attempts: [String(o.name)], trustAccepted: true, raw: {} }; },
  } });
  await runTasks({ store, herdr: f.herdr, git: f.git }, {
    repo: "/repo", availableHarnesses: ["claude", "codex", "agy"], maxConcurrency: 1,
  });
  assert.ok(String(started[0]!.name).startsWith("st-task-a-"));
  assert.equal(started[0]!.kind, "codex");
  store.close();
});
const opts = { repo: "/repo", cleanupOnVerified: true };
const states = (s: Store) => s.listEvents("t1").map((e) => e.to_state);

test("plan: dry-run persists nothing; real plan persists proposed->ready", () => {
  const store = new Store(":memory:");
  planTask(store, { request: "x", writeScope: ["src/**"], id: "d" }, "codex", true);
  assert.equal(store.getTask("d"), undefined);
  planTask(store, { request: "x", writeScope: ["src/**"], id: "p" }, "codex");
  assert.equal(store.getTask("p")!.state, "ready");
  assert.deepEqual(store.listEvents("p").map((e) => e.to_state), ["proposed", "ready"]);
});

test("plan: normalizes per-task harness alias", () => {
  const store = new Store(":memory:");
  planTask(store, { request: "x", writeScope: ["src/**"], id: "agy-task", harness: "antigravity" }, "codex");
  assert.equal(store.getTask("agy-task")!.contract.preferred_harness, "agy");
});

test("plan: rejects whole-repo scope", () => {
  assert.throws(() => planTask(new Store(":memory:"), { request: "x", writeScope: ["**"] }, "codex"), /invalid task contract/);
});

test("run: happy path verifies before cleanup, logs every transition, stores report+sha", async () => {
  const { store, herdr, git, calls } = setup();
  const warns: string[] = [];
  const r = await runTask({ store, herdr, git }, "t1", { ...opts, warn: (m) => warns.push(m) });
  assert.equal(r.status, "verified");
  assert.deepEqual(states(store), ["proposed", "ready", "leased", "running", "reported", "verified"]);
  assert.ok(calls.indexOf("verify") < calls.indexOf("remove"));
  const rec = store.getTask("t1")!;
  assert.equal(rec.verified_commit, SHA);
  assert.equal(rec.branch, "stampede/t1");
  assert.equal(rec.worktree_path, "/wt");
  assert.equal(JSON.parse(rec.report!).outcome, "verified");
  assert.equal(warns.length, 1); // stale hooks warning
  assert.equal(statusView(store, "t1").events!.length, 6);
});

test("run: blocked prompt is not success and worktree is preserved", async () => {
  const { store, herdr, git, calls } = setup({ herdr: { prompt: async () => ({ status: "blocked", raw: {} }) } });
  const r = await runTask({ store, herdr, git }, "t1", opts);
  assert.equal(r.status, "needs_human");
  assert.equal(store.getTask("t1")!.state, "failed");
  assert.ok(!calls.includes("remove"));
});

test("run: prompt stall error fails without verification", async () => {
  const err = new HerdrError("x", "agent_prompt_stalled", [], { code: 1, stdout: "", stderr: "" });
  const { store, herdr, git, calls } = setup({ herdr: { prompt: async () => { throw err; } } });
  const r = await runTask({ store, herdr, git }, "t1", opts);
  assert.equal(r.status, "failed");
  assert.ok(!calls.includes("verify") && !calls.includes("remove"));
});

test("run: trust_required -> needs_human, no prompt", async () => {
  const dialog = { text: "Trust?", options: [], selected: undefined, trustOption: undefined, acceptKeys: undefined };
  const { store, herdr, git, calls } = setup({ herdr: { startAgent: async () => ({ status: "trust_required", name: "n", attempts: ["n"], dialog }) } });
  const r = await runTask({ store, herdr, git }, "t1", opts);
  assert.equal(r.status, "needs_human");
  assert.ok(!calls.includes("prompt"));
});

test("run: out-of-scope change fails verification, no removal", async () => {
  const { store, herdr, git, calls } = setup({ git: { changedPathsSince: async () => [{ path: "src/a.ts" }, { path: "secrets.env" }] } });
  const r = await runTask({ store, herdr, git }, "t1", opts);
  assert.equal(r.status, "failed");
  assert.match(r.reason!, /out-of-scope.*secrets\.env/);
  assert.ok(!calls.includes("remove"));
  assert.equal(store.getTask("t1")!.verified_commit, null);
});

test("run: commit not new since base fails", async () => {
  const { store, herdr, git } = setup({ git: { verifyCommit: async () => ({ ok: false, reason: "not-new-since-base" }) } });
  const r = await runTask({ store, herdr, git }, "t1", opts);
  assert.equal(r.status, "failed");
  assert.match(r.reason!, /not-new-since-base/);
});

test("run: uncommitted or empty work fails", async () => {
  let s = setup({ git: { changedPaths: async () => [{ path: "src/a.ts" }] } });
  assert.match((await runTask({ store: s.store, herdr: s.herdr, git: s.git }, "t1", opts)).reason!, /uncommitted/);
  s = setup({ git: { changedPathsSince: async () => [] } });
  assert.match((await runTask({ store: s.store, herdr: s.herdr, git: s.git }, "t1", opts)).reason!, /no changes/);
});

test("run: refuses non-ready task", async () => {
  const { store, herdr, git } = setup();
  await runTask({ store, herdr, git }, "t1", opts);
  await assert.rejects(runTask({ store, herdr, git }, "t1", opts), /expected 'ready'/);
});

test("trust policy: default denies; auto-approve only with acceptKeys", () => {
  const d = (acceptKeys?: string[]) => ({ text: "", options: [], selected: 0, trustOption: 0, acceptKeys });
  const ctx = { name: "n", kind: "codex" };
  assert.equal(policyFor({ repo: "" })(d(["enter"]), ctx), "deny");
  assert.equal(policyFor({ repo: "", autoApproveTrust: true })(d(["enter"]), ctx), "accept");
  assert.equal(policyFor({ repo: "", autoApproveTrust: true })(d(undefined), ctx), "deny");
});

test("prompt embeds rules and contract on one line", () => {
  const store = new Store(":memory:");
  const c = planTask(store, { request: "line1\nline2", writeScope: ["src/**"], id: "q" }, "codex");
  const p = buildPrompt(c);
  assert.ok(!p.includes("\n"));
  assert.match(p, /write_scope/);
});

test("store: attachWorktree requires lease", () => {
  const store = new Store(":memory:");
  planTask(store, { request: "x", writeScope: ["src/**"], id: "z" }, "codex");
  assert.throws(() => store.attachWorktree("z", { worktreePath: "/p", branch: "b", workspaceId: "w" }), /not leased/);
});

test("trust accepted, then status blocked => not_ready, no prompt sent", async (t) => {
  const { HerdrAdapter } = await import("./adapters/herdr.js");
  const fixture = mkdtempSync(join(tmpdir(), "stampede-trust-fixture-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, "repo");
  mkdirSync(repo);
  let reads = 0;
  const herdrCalls: string[][] = [];
  const realHerdr = new HerdrAdapter(async (argv) => {
    herdrCalls.push(argv);
    if (argv[0] === "worktree" && argv[1] === "create") {
      return { code: 0, stdout: JSON.stringify({ result: { workspace: { workspace_id: "wX" }, root_pane: { pane_id: "wX:p1" }, worktree: { path: "/wt", branch: "stampede/t1" } } }), stderr: "" };
    }
    if (argv[0] === "agent" && argv[1] === "start") {
      return { code: 1, stdout: JSON.stringify({ error: { code: "agent_not_ready", message: "not ready" } }), stderr: "" };
    }
    if (argv[0] === "agent" && argv[1] === "read") {
      const txt = reads++ === 0
        ? "Quick safety check: trust this folder?\n\n ❯ 1. No, exit\n   2. Yes, I trust this folder\n"
        : "Enable .mcp.json servers?\n ❯ 1. Yes\n   2. No\n";
      return { code: 0, stdout: txt, stderr: "" };
    }
    if (argv[0] === "agent" && argv[1] === "get") {
      return { code: 0, stdout: JSON.stringify({ result: { agent_status: "blocked" } }), stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const { store, git } = setup();
  const r = await runTask({ store, herdr: realHerdr, git }, "t1", { ...opts, repo, autoApproveTrust: true });
  assert.equal(r.status, "failed");
  assert.match(r.reason!, /not_ready/);
  assert.ok(!herdrCalls.some((c) => c[1] === "prompt"));

  // Also if startAgent reported started, but getAgent before prompt shows non-idle (e.g. blocked), fail as needs_human without prompting
  const s2 = setup({ herdr: { getAgent: async (name: string) => ({ name, status: "blocked", raw: {} }) } });
  const r2 = await runTask({ store: s2.store, herdr: s2.herdr, git: s2.git }, "t1", opts);
  assert.equal(r2.status, "needs_human");
  assert.ok(!s2.calls.includes("prompt"));
});

test("run: claims lease BEFORE createWorktree and releases lease (leased->ready) if createWorktree fails", async () => {
  const store = new Store(":memory:");
  planTask(store, { request: "add a", writeScope: ["src/**"], id: "t1" }, "codex");
  let stateDuringCreate: string | undefined;
  const f = fakes({
    herdr: {
      createWorktree: async () => {
        stateDuringCreate = store.getTask("t1")?.state;
        throw new Error("boom");
      },
    },
  });
  await assert.rejects(runTask({ store, herdr: f.herdr, git: f.git }, "t1", opts), /boom/);
  assert.equal(stateDuringCreate, "leased");
  assert.equal(store.getTask("t1")!.state, "ready");
  assert.equal(store.getTask("t1")!.lease_token, null);

  // If lease is already claimed, createWorktree is never called
  store.claimLease("t1", { workerId: "other", leaseToken: "tok" });
  // Force state check or test claimLease race:
  const storeRace = new Store(":memory:");
  planTask(storeRace, { request: "add a", writeScope: ["src/**"], id: "t1" }, "codex");
  const origClaim = storeRace.claimLease.bind(storeRace);
  storeRace.claimLease = () => false;
  const fRace = fakes();
  await assert.rejects(runTask({ store: storeRace, herdr: fRace.herdr, git: fRace.git }, "t1", opts), /lost lease race/);
  assert.ok(!fRace.calls.includes("create"));
  void origClaim;
});

test("run: pins --base on createWorktree and rejects when source repo HEAD moved", async () => {
  const { store, herdr, git, createArgs } = setup();
  const r = await runTask({ store, herdr, git }, "t1", opts);
  assert.equal(r.status, "verified");
  assert.equal(createArgs[0]?.base, "b".repeat(40));

  // If worker committed on the source repo (headSha(repo) changed), verification fails
  let repoCalls = 0;
  const s2 = setup({
    git: {
      headSha: async (wt: string) => {
        if (wt === "/wt") return SHA;
        return repoCalls++ === 0 ? "b".repeat(40) : "c".repeat(40);
      },
    },
  });
  const r2 = await runTask({ store: s2.store, herdr: s2.herdr, git: s2.git }, "t1", opts);
  assert.equal(r2.status, "failed");
  assert.match(r2.reason!, /source repo HEAD moved/);
});
