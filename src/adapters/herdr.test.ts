import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HerdrAdapter, HerdrError, parseTrustDialog, detectRestartNeeded, parsePromptResult, type Runner, type RunResult } from "./herdr.js";

const ok = (o: unknown): RunResult => ({ code: 0, stdout: JSON.stringify(o), stderr: "" });
const okText = (s: string): RunResult => ({ code: 0, stdout: s, stderr: "" });
const fail = (code: string): RunResult => ({ code: 1, stdout: JSON.stringify({ error: { code, message: code } }), stderr: "" });

function mock(handler: (argv: string[], n: number) => RunResult) {
  const calls: string[][] = [];
  const run: Runner = async (argv) => {
    calls.push(argv);
    return handler(argv, calls.length - 1);
  };
  return { calls, adapter: new HerdrAdapter(run) };
}

const CODEX = `Do you trust the contents of this directory?\n\n› 1. Trust and continue\n  2. No, quit\n`;
const AGY = `Do you trust this folder?\n❯ 1. Yes, I trust this folder\n  2. No, exit\n`;
const CLAUDE = `Do you trust the files in this folder?\n\n  1. Yes, proceed\n❯ 2. No, exit\n`;
// Claude default highlights "No, exit": ensure trust needs Down only if trust is *after* selection.
const CLAUDE_DEFAULT_NO = `Quick safety check: trust this folder?\n\n ❯ 1. No, exit\n   2. Yes, I trust this folder\n`;

function worktreeFixture(t: { after: (cleanup: () => void) => void }): string {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "stampede-herdr-path-")));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, "repo with spaces");
  mkdirSync(repo);
  return repo;
}

test("createWorktree builds argv and passes an explicit path beside the repository", async (t) => {
  const repo = worktreeFixture(t);
  const root = join(dirname(repo), ".stampede-worktrees", "repo with spaces");
  const { calls, adapter } = mock(() =>
    ok({ result: { workspace: { workspace_id: "wD" }, root_pane: { pane_id: "wD:p1" }, worktree: { path: "/h/.herdr/worktrees/r/x", branch: "stampede/a; rm -rf /" } } }),
  );
  const w = await adapter.createWorktree({ repo, branch: "stampede/a; rm -rf /", label: "a" });
  assert.equal(dirname(calls[0]![7]!), root);
  assert.deepEqual(calls[0], ["worktree", "create", "--cwd", repo, "--branch", "stampede/a; rm -rf /", "--path", calls[0]![7]!, "--label", "a", "--no-focus"]);
  assert.equal(w.workspaceId, "wD");
  assert.equal(w.rootPaneId, "wD:p1");
  assert.equal(w.path, "/h/.herdr/worktrees/r/x");
  assert.equal(w.branch, "stampede/a; rm -rf /");
  await adapter.createWorktree({ repo, branch: "stampede/t1", base: "abc1234", label: "t1" });
  assert.equal(dirname(calls[1]![7]!), root);
  assert.notEqual(calls[0]![7], calls[1]![7]);
  assert.deepEqual(calls[1], ["worktree", "create", "--cwd", repo, "--branch", "stampede/t1", "--path", calls[1]![7]!, "--base", "abc1234", "--label", "t1", "--no-focus"]);
});

test("createWorktree path falls back to root_pane.cwd only (not workspace.cwd)", async (t) => {
  const repo = worktreeFixture(t);
  const mk = (result: unknown) => mock(() => ok({ result })).adapter.createWorktree({ repo, branch: "b" });
  assert.equal((await mk({ workspace: { workspace_id: "w" }, root_pane: { pane_id: "p", cwd: "/pane/cwd" } })).path, "/pane/cwd");
  assert.equal((await mk({ workspace: { workspace_id: "w", cwd: "/ws" }, root_pane: { pane_id: "p" } })).path, undefined);
});

test("createWorktree rejects malformed output", async (t) => {
  const { adapter } = mock(() => okText("garbage"));
  await assert.rejects(adapter.createWorktree({ repo: worktreeFixture(t), branch: "b" }), /missing workspace_id/);
});

test("createWorktree refuses a symlinked root before calling Herdr", async (t) => {
  const repo = worktreeFixture(t);
  symlinkSync(repo, join(dirname(repo), ".stampede-worktrees"), "dir");
  const { adapter, calls } = mock(() => ok({}));
  await assert.rejects(adapter.createWorktree({ repo, branch: "b" }), /not a regular directory/);
  assert.deepEqual(calls, []);
});

test("removeWorktree / closeWorkspace argv; errors carry code", async () => {
  const { calls, adapter } = mock((a) => (a[0] === "workspace" ? fail("workspace_not_found") : ok({})));
  await adapter.removeWorktree("wD");
  assert.deepEqual(calls[0], ["worktree", "remove", "--workspace", "wD", "--force"]);
  await assert.rejects(adapter.closeWorkspace("w0"), (e: unknown) => e instanceof HerdrError && e.code === "workspace_not_found");
});

test("parseTrustDialog: codex/agy accept with Enter only", () => {
  assert.deepEqual(parseTrustDialog(CODEX)?.acceptKeys, ["enter"]);
  assert.deepEqual(parseTrustDialog(AGY)?.acceptKeys, ["enter"]);
});

test("parseTrustDialog: claude where No,exit is highlighted needs down+enter", () => {
  const d = parseTrustDialog(CLAUDE_DEFAULT_NO)!;
  assert.equal(d.selected, 0);
  assert.equal(d.trustOption, 1);
  assert.deepEqual(d.acceptKeys, ["down", "enter"]);
});

test("parseTrustDialog: only the last numbered block; stray marker above is ignored", () => {
  const t = `❯ 1. old menu item\n  2. other\n\nDo you trust this folder?\n  1. Yes, I trust this folder\n  2. No, exit\n`;
  const d = parseTrustDialog(t)!;
  assert.equal(d.options.length, 2);
  assert.equal(d.selected, undefined);
  assert.equal(d.acceptKeys, undefined);
  // stray marker line above a dialog that does have its own marker
  const t2 = `❯ 3. stray\nTrust this folder?\n❯ 1. Yes, I trust this folder\n  2. No, exit\n`;
  assert.deepEqual(parseTrustDialog(t2)?.acceptKeys, ["enter"]);
});

test("parseTrustDialog: no marker or two markers => no keys, never defaults to option 0", () => {
  const none = parseTrustDialog("Trust this folder?\n  1. Yes, I trust this folder\n  2. No, exit\n")!;
  assert.equal(none.selected, undefined);
  assert.equal(none.trustOption, 0);
  assert.equal(none.acceptKeys, undefined);
  const two = parseTrustDialog("Trust this folder?\n❯ 1. Yes, I trust this folder\n› 2. No, exit\n")!;
  assert.equal(two.selected, undefined);
  assert.equal(two.acceptKeys, undefined);
});

test("parseTrustDialog: non-cursor markers and bad numbering are not accepted", () => {
  assert.equal(parseTrustDialog("Trust?\n> 1. Yes, I trust\n  2. No, exit\n")?.selected, 0);
  assert.equal(parseTrustDialog("Trust?\n❯1. Yes, I trust\n  2. No, exit\n"), undefined);
  assert.equal(parseTrustDialog("Trust?\n❯ 2. Yes, I trust\n  3. No, exit\n"), undefined);
});

test("parseTrustDialog: quoted greater-than text without a menu is not a cursor", () => {
  assert.equal(parseTrustDialog('Trust this folder?\n\nThe transcript included the line:\n> "Yes, I trust this folder"\n'), undefined);
});

test("parseTrustDialog: never picks a negative option; ambiguous/unknown => no keys", () => {
  // trust option is above highlighted No: cannot reach with down => no safe keys
  assert.equal(parseTrustDialog(CLAUDE)?.acceptKeys, undefined);
  assert.equal(parseTrustDialog("Trust?\n1. Maybe\n2. Later\n")?.acceptKeys, undefined);
  assert.equal(parseTrustDialog("$ ls\nfile"), undefined);
});

test("parseTrustDialog: fixture screens return the recorded parser results", async (t) => {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const fixturePath = join(here, "../../src/fixtures/trust-dialogs.json");
  const fixtures = JSON.parse(readFileSync(fixturePath, "utf8")) as {
    name: string; harness: string; screen: string;
    expect: null | { trustOption: number | null; selected: number | null; acceptKeys: string[] | null };
  }[];
  for (const fixture of fixtures) {
    const expected = fixture.expect;
    const actual = parseTrustDialog(fixture.screen);
    await t.test(fixture.name, () => {
      if (expected === null) {
        assert.equal(actual, undefined);
      } else {
        assert.ok(actual);
        assert.equal(actual.trustOption, expected.trustOption ?? undefined);
        assert.equal(actual.selected, expected.selected ?? undefined);
        assert.deepEqual(actual.acceptKeys, expected.acceptKeys ?? undefined);
      }
    });
  }
});

test("startAgent default policy does not send keys (trust_required)", async () => {
  const { calls, adapter } = mock((a) => (a[1] === "start" ? fail("agent_not_ready") : okText(CODEX)));
  const r = await adapter.startAgent({ name: "w1", kind: "codex", paneId: "wD:p1", timeoutMs: 1000, pollDelayMs: 0 });
  assert.equal(r.status, "trust_required");
  assert.ok(!calls.some((c) => c[1] === "send-keys"));
});

test("startAgent appends agent args after --", async () => {
  const { calls, adapter } = mock((a) => a[1] === "start" ? ok({ result: { type: "agent_started" } }) : ok({ result: { agent_status: "idle" } }));
  const r = await adapter.startAgent({ name: "w1", kind: "codex", paneId: "p", agentArgs: ["-m", "gpt-5", "-c", "model_reasoning_effort=high"], pollDelayMs: 0 });
  assert.equal(r.status, "started");
  assert.deepEqual(calls[0], ["agent", "start", "w1", "--kind", "codex", "--pane", "p", "--", "-m", "gpt-5", "-c", "model_reasoning_effort=high"]);
});

test("startAgent accepts trust via injected policy for claude-style dialog", async () => {
  let reads = 0;
  const { calls, adapter } = mock((a) => {
    if (a[1] === "start") return fail("agent_not_ready");
    if (a[1] === "read") return okText(reads++ === 0 ? CLAUDE_DEFAULT_NO : "claude ready >");
    if (a[1] === "get") return ok({ result: { agent_status: "idle" } });
    return ok({});
  });
  const r = await adapter.startAgent({ name: "w1", kind: "claude", paneId: "p", trustPolicy: () => "accept", pollDelayMs: 0 });
  assert.equal(r.status, "started");
  assert.deepEqual(calls.find((c) => c[1] === "send-keys"), ["agent", "send-keys", "w1", "down", "enter"]);
  assert.ok(calls.find((c) => c[1] === "read")!.includes("visible"));
});

test("detectRestartNeeded", () => {
  assert.ok(detectRestartNeeded("Updated.\nPlease restart Codex\n$ "));
  assert.ok(!detectRestartNeeded("all good"));
});

test("startAgent relaunches with fresh name after please-restart exit", async () => {
  const { calls, adapter } = mock((a) => {
    if (a[1] === "start") return ok({ result: { type: "agent_started" } });
    if (a[1] === "read") return okText("Please restart Codex\n$ ");
    if (a[1] === "get") return a[2] === "w1" ? fail("agent_not_found") : ok({ result: { agent_status: "idle" } });
    return ok({});
  });
  const r = await adapter.startAgent({ name: "w1", kind: "codex", paneId: "p", pollAttempts: 2, pollDelayMs: 0 });
  assert.equal(r.status, "started");
  assert.deepEqual(r.status === "started" && r.attempts, ["w1", "w1-r1"]);
  assert.equal(calls.filter((c) => c[1] === "start").length, 2);
});

test("startAgent reports exited when restarts exhausted", async () => {
  const { adapter } = mock((a) => (a[1] === "start" ? ok({}) : a[1] === "get" ? ok({ result: {} }) : okText("Please restart")));
  const r = await adapter.startAgent({ name: "w1", kind: "codex", paneId: "p", maxRestarts: 1, pollAttempts: 2, pollDelayMs: 0 });
  assert.equal(r.status, "exited");
});

test("startAgent: no status after trust keys => not_ready (does not claim started)", async () => {
  let reads = 0;
  const { adapter } = mock((a) => {
    if (a[1] === "start") return fail("agent_not_ready");
    if (a[1] === "get") return ok({ result: {} });
    if (a[1] === "read") return okText(reads++ === 0 ? CODEX : "loading...");
    return ok({});
  });
  const r = await adapter.startAgent({ name: "w1", kind: "codex", paneId: "p", trustPolicy: () => "accept", pollAttempts: 2, pollDelayMs: 0 });
  assert.equal(r.status, "not_ready");
});

test("startAgent: trust keys sent but harness quits => exited, not started", async () => {
  let reads = 0;
  const { adapter } = mock((a) => {
    if (a[1] === "start") return fail("agent_not_ready");
    if (a[1] === "get") return fail("agent_not_found");
    if (a[1] === "read") return okText(reads++ === 0 ? CODEX : "Please restart Codex");
    return ok({});
  });
  const r = await adapter.startAgent({ name: "w1", kind: "codex", paneId: "p", trustPolicy: () => "accept", maxRestarts: 0, pollAttempts: 2, pollDelayMs: 0 });
  assert.equal(r.status, "exited");
});

test("prompt argv: name+text positional (no --), then flags; parses nested status", async () => {
  const { calls, adapter } = mock(() => ok({ result: { agent: { name: "w1", agent_status: "done", interactive_ready: true } } }));
  const r = await adapter.prompt("w1", "--evil $(x)", { timeoutMs: 5000, until: ["done", "blocked"] });
  assert.deepEqual(calls[0], ["agent", "prompt", "w1", "--evil $(x)", "--wait", "--until", "done", "--until", "blocked", "--timeout", "5000"]);
  assert.equal(r.status, "done");
  assert.equal(r.interactiveReady, true);
  assert.equal(r.name, "w1");
  assert.equal(parsePromptResult(JSON.stringify({ result: { agent_status: "done", status: "done" } })).status, undefined);
  assert.equal(parsePromptResult("{}").status, undefined);
  assert.equal(parsePromptResult("not json").status, undefined);
});

test("getAgent reads top-level result.agent_status (legacy shape)", async () => {
  const { adapter } = mock(() => ok({ result: { agent_status: "working", status: "done" } }));
  assert.equal((await adapter.getAgent("w1")).status, "working");
});

test("getAgent tolerates absent status", async () => {
  const { adapter } = mock(() => ok({ result: { agent: { name: "w1" } } }));
  assert.equal((await adapter.getAgent("w1")).status, undefined);
});

test("parseTrustDialog: unnumbered claude-style menu resolves Down,Enter (cursor on 'No, exit')", async () => {
  const { parseTrustDialog } = await import("./herdr.js");
  const d = parseTrustDialog(
    "Accessing workspace:\n\n /x/y\n\n Quick safety check: Is this a project you trust?\n\n Security guide\n\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n",
  )!;
  assert.equal(d.selected, 0);
  assert.equal(d.trustOption, 1);
  assert.deepEqual(d.acceptKeys, ["down", "enter"]);
});

test("parseTrustDialog: unnumbered menu without a single cursor marker is not resolved", async () => {
  const { parseTrustDialog } = await import("./herdr.js");
  assert.equal(parseTrustDialog("Do you trust this?\n\n  No, exit\n  Yes, I trust this folder\n"), undefined);
});

test("getAgent reads nested result.agent.agent_status (live shape) and legacy top-level", async () => {
  const mk = (o: unknown) => new HerdrAdapter((async () => ok(o)) as Runner);
  assert.equal((await mk({ result: { agent: { agent_status: "idle" } } }).getAgent("a")).status, "idle");
  assert.equal((await mk({ result: { agent_status: "working" } }).getAgent("a")).status, "working");
});

test("startAgent: trust accepted, then status blocked => not_ready (or trust_required if dialog)", async () => {
  let reads = 0;
  const { calls, adapter } = mock((a) => {
    if (a[1] === "start") return fail("agent_not_ready");
    if (a[1] === "get") return ok({ result: { agent_status: "blocked" } });
    if (a[1] === "read") return okText(reads++ === 0 ? CLAUDE_DEFAULT_NO : "Enable .mcp.json servers?\n❯ 1. Yes\n  2. No\n");
    return ok({});
  });
  const r = await adapter.startAgent({ name: "w1", kind: "claude", paneId: "p", trustPolicy: () => "accept", pollAttempts: 3, pollDelayMs: 0 });
  assert.equal(r.status, "not_ready");
  assert.ok(!calls.some((c) => c[1] === "prompt"));

  // And if the post-trust blocked screen is still a trust dialog => trust_required
  const { adapter: a2 } = mock((a) => {
    if (a[1] === "start") return fail("agent_not_ready");
    if (a[1] === "get") return ok({ result: { agent_status: "blocked" } });
    if (a[1] === "read") return okText(CODEX);
    return ok({});
  });
  const r2 = await a2.startAgent({ name: "w1", kind: "codex", paneId: "p", trustPolicy: () => "accept", pollAttempts: 2, pollDelayMs: 0 });
  assert.equal(r2.status, "trust_required");
});
