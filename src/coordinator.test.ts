import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "./storage/store.js";
import { planTask, runTask, statusView, buildPrompt, policyFor } from "./coordinator.js";
import { HerdrError, type HerdrAdapter } from "./adapters/herdr.js";
import type { GitAdapter } from "./adapters/git.js";
import { classifyScope } from "./adapters/git.js";

const SHA = "a".repeat(40);

function fakes(over: { herdr?: Record<string, unknown>; git?: Record<string, unknown> } = {}) {
  const calls: string[] = [];
  const herdr = {
    integrationStatus: async () => "codex: outdated (v8 < v10) (/x)\n",
    createWorktree: async () => { calls.push("create"); return { workspaceId: "wX", rootPaneId: "wX:p1", path: "/wt", branch: "b", raw: {} }; },
    removeWorktree: async () => { calls.push("remove"); },
    startAgent: async (o: { name: string }) => ({ status: "started", name: o.name, attempts: [o.name], trustAccepted: true, raw: {} }),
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
  return { herdr, git, calls };
}

function setup(over?: Parameters<typeof fakes>[0]) {
  const store = new Store(":memory:");
  const f = fakes(over);
  planTask(store, { request: "add a", writeScope: ["src/**"], id: "t1" }, "codex");
  return { store, ...f };
}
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
