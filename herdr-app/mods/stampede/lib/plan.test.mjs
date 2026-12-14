import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, realpath } from "node:fs/promises";
import {
  matchLaunchedWorker,
  comparableFolder,
  extractPlanMarker,
  resolvePlanFile,
  cleanPlanRef,
  markerIdentity,
  findDispatchedMarker,
  addDispatchedMarkers,
  MAX_DISPATCHED_MARKERS,
  planRefBases,
  resolveIsolation,
  findScopeOverlaps,
  buildLeaderPrompt,
  buildWorkerPrompt,
  normalizePlanResources,
  parseResourceRange,
  assignTaskResources,
  resourceLockName,
  substituteResources,
  resourceConflicts,
  resolveLeaseRoot,
  leaseScriptPath,
  markerKey,
  canonicalPlanId,
  argvForTask,
  isValidModelName,
  modelArgsFor,
  normalizeHarnessKind,
  validatePlan,
  validateLeaderPlan,
  normalizeTask,
  nextMarkerIssue,
  concurrentDispatchCheck,
  planSnapshotCheck,
  countMarkers,
  markerReposted,
  normalizePlanBase,
  normalizeWorkerPlacement,
  taskWorkerPlacement,
  workerLaunchTarget,
  effortArgsFor,
  harnessBalanceNote,
} from "./plan.js";

const marker = "STAMPEDE_PLAN_x:";
const plan = { planId: "p1", tasks: [{ id: "a" }] };
test("extracts inline marker and ignores reserved examples", () => {
  assert.deepEqual(extractPlanMarker(`${marker} ${JSON.stringify(plan)}`, marker), { status: "ok", plan });
  assert.equal(extractPlanMarker(`${marker} {"planId":"EXAMPLE"}\n${marker} ${JSON.stringify(plan)}`, marker).status, "ok");
});
test("extracts wrapped JSON", () => {
  const wrapped = `${marker} {\n│ "planId": "wrapped plan",\n│ "tasks": []\n│}`;
  assert.equal(extractPlanMarker(wrapped, marker).plan.planId, "wrapped plan");
});
test("truncated marker and rendering-stripped backslashes are unreadable", () => {
  assert.equal(extractPlanMarker(`${marker} {"planId":"cut"`, marker).status, "unreadable");
  assert.equal(extractPlanMarker(`${marker} {"planId":"p","tasks":[{"request":"C:\\Users\\x"`, marker).status, "unreadable");
  // Round-two terminal capture: Markdown removed the escapes around the quoted phrase.
  assert.equal(extractPlanMarker(`${marker} {"planId":"p","tasks":[{"request":"Use "quoted" text"}]}`, marker).status, "unreadable");
  assert.equal(extractPlanMarker(`${marker} {"planId":"p","tasks":[{"request":"C:Usersx"}]}`, marker).status, "ok");
  assert.equal(extractPlanMarker("nothing here", marker).status, "none");
});
test("reads file marker", () => assert.deepEqual(extractPlanMarker(`${marker} @.stampede/p.json`, marker), { status: "file", ref: ".stampede/p.json", refs: [".stampede/p.json"] }));

const fileMarker = "STAMPEDE_PLAN_942bdcbe:";
test("wrapped @path: Claude Code screen with ⏺ and two-space indent", () => {
  const screen = `⏺ ${fileMarker} @/Users/me/.herdr/\n  stampede-plans/stampede-round-7.json\n\n> `;
  assert.deepEqual(extractPlanMarker(screen, fileMarker), {
    status: "file",
    ref: "/Users/me/.herdr/",
    refs: ["/Users/me/.herdr/stampede-plans/stampede-round-7.json", "/Users/me/.herdr/"],
  });
});
test("wrapped @path: whole path pushed onto the line after the token (round-17 screen)", () => {
  const screen = `${fileMarker}\n  @/Users/me/.herdr/stampede-plans/ghostwriter-round-17.json\n\n✻ Crunched for 17s · done`;
  assert.deepEqual(extractPlanMarker(screen, fileMarker), {
    status: "file",
    ref: "/Users/me/.herdr/stampede-plans/ghostwriter-round-17.json",
    refs: ["/Users/me/.herdr/stampede-plans/ghostwriter-round-17.json"],
  });
  // The pushed-down path can itself wrap.
  const twice = `⏺ ${fileMarker}\n  @/Users/me/.herdr/stampede-plans/\n  ghostwriter-round-17.json\n`;
  assert.equal(extractPlanMarker(twice, fileMarker).refs[0], "/Users/me/.herdr/stampede-plans/ghostwriter-round-17.json");
  // A blank token line followed by prose is still unreadable, not a file marker.
  assert.equal(extractPlanMarker(`${fileMarker}\n  see the plan above\n`, fileMarker).status, "unreadable");
});
test("wrapped @path: three-line wrap joins up to three continuation lines, longest first", () => {
  const screen = `⏺ ${fileMarker} @/Users/me/\n  .herdr/stampede-\n  plans/stampede-\n  round-7.json\n  extra-token`;
  assert.deepEqual(extractPlanMarker(screen, fileMarker).refs, [
    "/Users/me/.herdr/stampede-plans/stampede-round-7.json",
    "/Users/me/.herdr/stampede-plans/stampede-",
    "/Users/me/.herdr/stampede-",
    "/Users/me/",
  ]);
});
test("wrapped @path: normal prose or a blank line on the next line is not joined", () => {
  const prose = extractPlanMarker(`⏺ ${fileMarker} @.stampede/plan-r8.json\n  Workers will start shortly.`, fileMarker);
  assert.deepEqual(prose, { status: "file", ref: ".stampede/plan-r8.json", refs: [".stampede/plan-r8.json"] });
  const blank = extractPlanMarker(`⏺ ${fileMarker} @.stampede/plan-r8.json\n\n  stray-token`, fileMarker);
  assert.deepEqual(blank.refs, [".stampede/plan-r8.json"]);
  // Text after the ref on its own line means it was not wrapped.
  const trailing = extractPlanMarker(`${fileMarker} @.stampede/plan-r8.json (approved)\n  more`, fileMarker);
  assert.deepEqual(trailing.refs, [".stampede/plan-r8.json"]);
});
test("wrapped @path: codex-style bullet and gutters", () => {
  const screen = `• ${fileMarker} @/home/u/.herdr/stampede-\n  plans/round-7.json\n\n› `;
  assert.deepEqual(extractPlanMarker(screen, fileMarker).refs, ["/home/u/.herdr/stampede-plans/round-7.json", "/home/u/.herdr/stampede-"]);
  const bordered = `│ ${fileMarker} @/home/u/.herdr/x/ │\n│ plan.json │`;
  assert.deepEqual(extractPlanMarker(bordered, fileMarker).refs, ["/home/u/.herdr/x/plan.json", "/home/u/.herdr/x/"]);
});

test("resolvePlanFile allows repo and ~/.herdr files, rejects escapes and invalid files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "stampede-plan-"));
  const repo = path.join(root, "repo"), home = path.join(root, "home");
  const allowed = path.join(repo, ".stampede"), herdr = path.join(home, ".herdr");
  const outside = path.join(root, "outside");
  await Promise.all([mkdir(allowed, { recursive: true }), mkdir(herdr, { recursive: true })]);
  const good = JSON.stringify(plan);
  await writeFile(path.join(allowed, "p.json"), good);
  await writeFile(path.join(herdr, "p.json"), good);
  await writeFile(path.join(allowed, "bad.json"), "{");
  await writeFile(path.join(allowed, "example.json"), '{"planId":"EXAMPLE"}');
  await writeFile(path.join(outside, "escape.json").replace(/[^/]+$/, "escape.json"), good).catch(async () => { await mkdir(outside, { recursive: true }); await writeFile(path.join(outside, "escape.json"), good); });
  const context = { repo, home, readFile: (file, encoding) => import("node:fs/promises").then((fs) => fs.readFile(file, encoding)), realpath };
  assert.equal((await resolvePlanFile(".stampede/p.json", context)).ok, true);
  assert.equal((await resolvePlanFile(path.join(allowed, "p.json"), context)).ok, true);
  assert.equal((await resolvePlanFile(path.join(herdr, "p.json"), context)).ok, true);
  for (const ref of ["../outside/escape.json", path.join(outside, "escape.json"), ".stampede/missing.json", ".stampede/bad.json", ".stampede/example.json"]) assert.equal((await resolvePlanFile(ref, context)).ok, false, ref);
  const link = path.join(repo, "linked.json");
  const fs = await import("node:fs/promises");
  await fs.symlink(path.join(outside, "escape.json"), link);
  assert.equal((await resolvePlanFile("linked.json", context)).ok, false);
});
test("isolation plan setting takes precedence over run; defaults to worktrees", () => {
  for (const [run, plan, expected] of [[{}, {}, "worktrees"], [{ isolation: "tabs" }, {}, "tabs"], [{ isolation: "tabs" }, { isolation: "worktrees" }, "worktrees"], [{ isolation: "worktrees" }, { isolation: "tabs" }, "tabs"], [{ isolation: "bad" }, { isolation: "bad" }, "worktrees"]]) assert.equal(resolveIsolation(run, plan), expected);
});
test("reports overlapping scopes", () => {
  assert.equal(findScopeOverlaps([{ id: "a", write_scope: ["src/**"] }, { id: "b", write_scope: ["src/**"] }])[0].reason, "identical glob");
  assert.ok(findScopeOverlaps([{ id: "a", write_scope: ["src/**"] }, { id: "b", write_scope: ["src/foo.ts"] }]).length);
  assert.ok(findScopeOverlaps([{ id: "a", write_scope: ["src/foo.ts"] }, { id: "b", write_scope: ["src/foo.ts"] }]).length);
  assert.deepEqual(findScopeOverlaps([{ id: "a", write_scope: ["src/a.ts"] }, { id: "b", write_scope: ["src/a.tsx"] }]), []);
  assert.deepEqual(findScopeOverlaps([{ id: "a", write_scope: ["src/*.ts"] }, { id: "b", write_scope: ["test/*.ts"] }]), []);
});
test("leader prompt describes file handoff and marker keys are stable", () => {
  const prompt = buildLeaderPrompt("claude", ["gemini"], marker, "goal");
  assert.match(prompt, /@\.stampede\/plan-<planId>\.json/);
  const step4 = prompt.split("\n").find((l) => l.startsWith("4. "));
  assert.match(step4, /short repo-relative path/);
  assert.match(step4, /last line of your reply, then stop/);
  assert.match(prompt, /40 lines/);
  assert.match(prompt, /backslashes/);
  assert.match(prompt, /EXAMPLE/);
  assert.match(prompt, /isolation/);
  assert.match(prompt, /model/);
  assert.match(prompt, /fallback/);
  assert.match(prompt, /Assign harnesses by fit and spread the work across them; do not favour your own harness, and give a one-line reason for each assignment\./);
  assert.match(prompt, /gemini gemini-2.5-pro/);
  // Ensure the EXAMPLE marker line remains valid JSON on a single line
  const exampleLine = prompt.split("\n").find((l) => l.startsWith(marker));
  assert.ok(exampleLine);
  assert.doesNotThrow(() => JSON.parse(exampleLine.slice(marker.length).trim()));
  assert.equal(markerKey("x"), markerKey("x"));
  assert.notEqual(markerKey("x"), markerKey("y"));
});

test("Leader format example prefers a worker other than the Leader when possible", () => {
  const exampleHarness = (leader, workers) => {
    const prompt = buildLeaderPrompt(leader, workers, marker, "");
    const line = prompt.split("\n").find((l) => l.startsWith(marker));
    return JSON.parse(line.slice(marker.length).trim()).tasks[0].preferred_harness;
  };
  assert.equal(exampleHarness("claude", ["claude", "codex"]), "codex");
  assert.equal(exampleHarness("claude", ["claude"]), "claude");
});

test("harnessBalanceNote only reports a majority skew in a multi-worker plan", () => {
  const tasks = (harnesses) => harnesses.map((preferred_harness, i) => ({ id: `t${i}`, preferred_harness }));
  assert.equal(harnessBalanceNote({ tasks: tasks(["claude", "codex", "claude", "codex"]), workers: ["claude", "codex"] }), null);
  assert.equal(harnessBalanceNote({ tasks: tasks(["claude", "claude"]), workers: ["claude", "codex"] }), null);
  assert.equal(harnessBalanceNote({ tasks: tasks(["claude", "claude", "claude"]), workers: ["claude"] }), null);
  assert.equal(harnessBalanceNote({ tasks: tasks(["claude", "claude", "claude", "claude", "codex"]), workers: ["claude", "antigravity"] }), "claude has 4 of 5 tasks; antigravity has none");
  assert.equal(harnessBalanceNote({ tasks: tasks(["antigravity", "antigravity", "claude"]), workers: ["claude", "codex"] }), "antigravity has 2 of 3 tasks; codex has none");
});

test("isValidModelName validates model name constraints", () => {
  // Valid names
  assert.equal(isValidModelName("sonnet"), true);
  assert.equal(isValidModelName("claude-3-7-sonnet-20250219"), true);
  assert.equal(isValidModelName("gpt-5-codex"), true);
  assert.equal(isValidModelName("gemini-2.5-pro"), true);
  assert.equal(isValidModelName("us.anthropic.claude-3-5-haiku-20241022-v1:0"), true);
  assert.equal(isValidModelName("meta-llama/Llama-3-70b-chat"), true);
  assert.equal(isValidModelName("a".repeat(80)), true);

  // Invalid names
  assert.equal(isValidModelName(""), false);
  assert.equal(isValidModelName("   "), false);
  assert.equal(isValidModelName("claude sonnet"), false);
  assert.equal(isValidModelName("model;rm -rf"), false);
  assert.equal(isValidModelName("model$name"), false);
  assert.equal(isValidModelName("model&name"), false);
  assert.equal(isValidModelName("model|name"), false);
  assert.equal(isValidModelName("model>name"), false);
  assert.equal(isValidModelName("model<name"), false);
  assert.equal(isValidModelName("model`name`"), false);
  assert.equal(isValidModelName("a".repeat(81)), false);
  assert.equal(isValidModelName(null), false);
  assert.equal(isValidModelName(undefined), false);
  assert.equal(isValidModelName(123), false);
  assert.equal(isValidModelName({}), false);
});

test("modelArgsFor produces correct flags and warnings across harnesses", () => {
  // claude
  assert.deepEqual(modelArgsFor("claude", "sonnet"), { args: ["--model", "sonnet"] });
  assert.deepEqual(modelArgsFor(" Claude ", "claude-3-7-sonnet-20250219"), { args: ["--model", "claude-3-7-sonnet-20250219"] });
  // codex without effort
  assert.deepEqual(modelArgsFor("codex", "gpt-5-codex"), { args: ["-m", "gpt-5-codex"] });
  // codex with effort (low, medium, high)
  assert.deepEqual(modelArgsFor("codex", "gpt-5-codex", "low"), { args: ["-m", "gpt-5-codex", "-c", "model_reasoning_effort=low"] });
  assert.deepEqual(modelArgsFor("codex", "gpt-5-codex", "medium"), { args: ["-m", "gpt-5-codex", "-c", "model_reasoning_effort=medium"] });
  assert.deepEqual(modelArgsFor("codex", "gpt-5-codex", "high"), { args: ["-m", "gpt-5-codex", "-c", "model_reasoning_effort=high"] });
  assert.deepEqual(modelArgsFor("codex", "gpt-5-codex", "HIGH"), { args: ["-m", "gpt-5-codex", "-c", "model_reasoning_effort=high"] });
  // effort ignored for non-codex
  assert.deepEqual(modelArgsFor("claude", "sonnet", "high"), { args: ["--model", "sonnet"] });
  // agy and antigravity alias
  assert.deepEqual(modelArgsFor("agy", "gemini-2.5-pro"), { args: ["--model", "gemini-2.5-pro"] });
  assert.deepEqual(modelArgsFor("antigravity", "gemini-2.5-pro"), { args: ["--model", "gemini-2.5-pro"] });
  assert.deepEqual(modelArgsFor("  AntiGravity  ", "gemini-2.5-pro"), { args: ["--model", "gemini-2.5-pro"] });

  // No model or empty model
  assert.deepEqual(modelArgsFor("claude"), { args: [] });
  assert.deepEqual(modelArgsFor("codex", ""), { args: [] });
  assert.deepEqual(modelArgsFor("agy", "   "), { args: [] });

  // Invalid model -> no flags
  assert.deepEqual(modelArgsFor("claude", "bad model"), { args: [] });

  // Unknown harness with model set -> no flags and warning
  const unknown = modelArgsFor("unknown-harness", "some-model");
  assert.deepEqual(unknown.args, []);
  assert.match(unknown.warning, /Unknown harness "unknown-harness"/);

  // Unknown harness without model -> no flags, no warning
  assert.deepEqual(modelArgsFor("unknown-harness"), { args: [] });
});

test("argvForTask preserves existing behavior when task has no model", () => {
  assert.deepEqual(argvForTask({ key: "claude" }), ["claude"]);
  assert.deepEqual(argvForTask({ key: "codex" }), ["codex"]);
  assert.deepEqual(argvForTask({ key: "antigravity" }), ["agy", "-i"]);
  assert.deepEqual(argvForTask({ key: "agy" }), ["agy", "-i"]);
  assert.deepEqual(argvForTask({ key: "gemini" }), ["gemini", "-i"]);
  assert.deepEqual(argvForTask({ run: ["custom-agent", "--flag"] }), ["custom-agent", "--flag"]);

  // Task without model
  assert.deepEqual(argvForTask({ key: "claude" }, { id: "t1" }), ["claude"]);
  assert.deepEqual(argvForTask({ key: "claude" }, { model: "" }), ["claude"]);
  assert.deepEqual(argvForTask({ key: "claude" }, { model: "   " }), ["claude"]);
  assert.deepEqual(argvForTask({ key: "claude" }, { model: "invalid model" }), ["claude"]);
  assert.deepEqual(argvForTask({ key: "antigravity" }, { id: "t1" }), ["agy", "-i"]);
});

test("argvForTask appends model flags and handles agy -i ordering", () => {
  // claude
  assert.deepEqual(argvForTask({ key: "claude" }, { model: "sonnet" }), ["claude", "--model", "sonnet"]);
  // codex without effort
  assert.deepEqual(argvForTask({ key: "codex" }, { model: "gpt-5-codex" }), ["codex", "-m", "gpt-5-codex"]);
  // codex with effort
  assert.deepEqual(argvForTask({ key: "codex" }, { model: "gpt-5-codex", effort: "high" }), [
    "codex",
    "-m",
    "gpt-5-codex",
    "-c",
    "model_reasoning_effort=high",
  ]);
  // agy: flags go BEFORE -i
  assert.deepEqual(argvForTask({ key: "agy" }, { model: "gemini-2.5-pro" }), [
    "agy",
    "--model",
    "gemini-2.5-pro",
    "-i",
  ]);
  // antigravity resolves to agy and places model before -i
  assert.deepEqual(argvForTask({ key: "antigravity" }, { model: "gemini-2.5-pro" }), [
    "agy",
    "--model",
    "gemini-2.5-pro",
    "-i",
  ]);
  // agy base already with -i
  assert.deepEqual(argvForTask({ run: ["agy", "-i"] }, { model: "gemini-2.5-pro" }), [
    "agy",
    "--model",
    "gemini-2.5-pro",
    "-i",
  ]);
  // agy base with --prompt-interactive
  assert.deepEqual(argvForTask({ run: ["agy", "--prompt-interactive"] }, { model: "gemini-2.5-pro" }), [
    "agy",
    "--model",
    "gemini-2.5-pro",
    "--prompt-interactive",
  ]);
  // Unknown harness with model -> no flags
  assert.deepEqual(argvForTask({ key: "custom" }, { model: "some-model" }), ["custom"]);
});

test("canonicalPlanId includes model in fallback canonical string", () => {
  const planA = {
    tasks: [
      { id: "t1", request: "build", write_scope: ["src/**"], preferred_harness: "claude", model: "sonnet" },
    ],
  };
  const planB = {
    tasks: [
      { id: "t1", request: "build", write_scope: ["src/**"], preferred_harness: "claude", model: "haiku" },
    ],
  };
  const planNoModel = {
    tasks: [
      { id: "t1", request: "build", write_scope: ["src/**"], preferred_harness: "claude" },
    ],
  };

  assert.notEqual(canonicalPlanId(planA), canonicalPlanId(planB));
  assert.notEqual(canonicalPlanId(planA), canonicalPlanId(planNoModel));
  assert.equal(canonicalPlanId(planA), "t1:src/**:claude:sonnet:build");
  assert.equal(canonicalPlanId(planNoModel), "t1:src/**:claude::build");

  // Plans with explicit planId still use planId
  assert.equal(canonicalPlanId({ planId: "custom-id", tasks: planA.tasks }), "custom-id");
});

test("validatePlan and normalizeTask accept and normalize model, effort, and fallback", () => {
  const goodPlan = {
    approvedByUser: true,
    tasks: [
      {
        id: "t1",
        request: "do work",
        write_scope: ["src/**"],
        preferred_harness: "claude",
        model: "  claude-3-7-sonnet-20250219  ",
        effort: "high", // ignored for claude
        fallback: ["antigravity", "codex", "claude", "agy"],
      },
      {
        id: "t2",
        request: "review code",
        write_scope: ["src/**"],
        preferred_harness: "codex",
        model: "gpt-5-codex",
        effort: "medium",
        fallback: ["claude"],
      },
    ],
  };

  const res = validatePlan(goodPlan);
  assert.equal(res.ok, true);
  assert.equal(res.plan.tasks[0].model, "claude-3-7-sonnet-20250219");
  assert.equal(res.plan.tasks[0].effort, undefined); // ignored on claude
  // fallback normalized: antigravity -> agy, duplicate agy removed, claude (preferred) removed
  assert.deepEqual(res.plan.tasks[0].fallback, ["agy", "codex"]);

  assert.equal(res.plan.tasks[1].model, "gpt-5-codex");
  assert.equal(res.plan.tasks[1].effort, "medium");
  assert.deepEqual(res.plan.tasks[1].fallback, ["claude"]);

  // normalizeTask works directly
  const single = normalizeTask(goodPlan.tasks[1], "claude");
  assert.equal(single.model, "gpt-5-codex");
  assert.equal(single.effort, "medium");

  // Empty model trimmed is treated as harness default (undefined)
  const emptyModel = normalizeTask({ id: "t3", request: "test", write_scope: ["src/**"], model: "   " });
  assert.equal(emptyModel.model, undefined);
});

test("validatePlan rejects invalid model names and codex effort", () => {
  const badModel = {
    approvedByUser: true,
    tasks: [
      {
        id: "t1",
        request: "do work",
        write_scope: ["src/**"],
        model: "invalid model name",
      },
    ],
  };
  const resBadModel = validatePlan(badModel);
  assert.equal(resBadModel.ok, false);
  assert.match(resBadModel.error, /tasks\[0\]\.model/);
  assert.match(resBadModel.error, /Must match/);

  const badEffort = {
    approvedByUser: true,
    tasks: [
      {
        id: "t1",
        request: "do work",
        write_scope: ["src/**"],
        preferred_harness: "codex",
        effort: "ultra",
      },
    ],
  };
  const resBadEffort = validatePlan(badEffort);
  assert.equal(resBadEffort.ok, false);
  assert.match(resBadEffort.error, /tasks\[0\]\.effort/);
  assert.match(resBadEffort.error, /one of low, medium, high/);
});

test("validatePlan accepts and normalizes an optional plan repo", async () => {
  const { validatePlan: vp, normalizePlanRepo } = await import("./plan.js");
  const base = { approvedByUser: true, tasks: [{ id: "a", request: "do it", write_scope: ["src/**"] }] };
  const none = vp(base);
  assert.equal(none.ok, true);
  assert.equal("repo" in none.plan, false);
  const ok = vp({ ...base, repo: "/Users/me/proj//" });
  assert.equal(ok.ok, true);
  assert.equal(ok.plan.repo, "/Users/me/proj");
  assert.deepEqual(normalizePlanRepo("/"), { ok: true, repo: "/" });
  assert.deepEqual(normalizePlanRepo(null), { ok: true, repo: undefined });
});

test("validatePlan rejects invalid plan repo values", () => {
  const base = { approvedByUser: true, tasks: [{ id: "a", request: "do it", write_scope: ["src/**"] }] };
  const bad = (repo) => validatePlan({ ...base, repo });
  assert.match(bad("relative/path").error, /must be an absolute path/);
  assert.match(bad("~/proj").error, /must be an absolute path/);
  assert.match(bad("/Users/me/../other").error, /must not contain "\.\." segments/);
  assert.match(bad("/Users/me/proj/..").error, /must not contain "\.\." segments/);
  assert.match(bad("   ").error, /must not be empty or whitespace/);
  assert.match(bad("").error, /must not be empty or whitespace/);
  assert.match(bad(`/${"a".repeat(1024)}`).error, /at most 1024 characters/);
  assert.match(bad(42).error, /must be a string/);
  assert.equal(bad(`/${"a".repeat(1023)}`).ok, true);
  assert.equal(bad("/Users/me/..proj").ok, true);
});

test("Leader prompt mentions the plan repo field", () => {
  const prompt = buildLeaderPrompt("claude", ["codex"], marker, "");
  assert.match(prompt, /"repo" \(absolute path of the git repository the workers should work in\); it is required when your folder is not a git repository/);
});

test("markerIdentity: file markers use the cleaned first-line ref, inline ones a stable hash", () => {
  assert.equal(markerIdentity({ status: "file", ref: "`.herdr/7d.json`.", refs: [".herdr/7d.jsonX", ".herdr/7d.json"] }), "file:.herdr/7d.json");
  assert.equal(markerIdentity({ status: "file", ref: ".stampede/plan-<planId>.json" }), null);
  const a = markerIdentity({ status: "ok", plan: { planId: "p1", tasks: [{ request: "a  b" }] } });
  const b = markerIdentity({ status: "ok", plan: { planId: "p1", tasks: [{ request: "a  b" }] } });
  const c = markerIdentity({ status: "ok", plan: { planId: "p2", tasks: [] } });
  assert.match(a, /^inline:[0-9a-f]{8}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
  for (const found of [null, { status: "none" }, { status: "unreadable", snippet: "{" }]) assert.equal(markerIdentity(found), null);
  assert.equal(cleanPlanRef("'a.json',"), "a.json");
});

test("dispatchedMarkers: add dedupes, keeps the last 50, and finds by id", () => {
  let list = addDispatchedMarkers(undefined, ["file:a", "file:a", null, "file:b"], "p1", 5);
  assert.deepEqual(list, [{ id: "file:a", planId: "p1", at: 5 }, { id: "file:b", planId: "p1", at: 5 }]);
  list = addDispatchedMarkers(list, ["file:a"], "p2", 6);
  assert.equal(list.length, 2);
  assert.equal(findDispatchedMarker(list, "file:b").planId, "p1");
  assert.equal(findDispatchedMarker(list, "file:c"), null);
  assert.equal(findDispatchedMarker(list, null), null);
  for (let i = 0; i < 60; i++) list = addDispatchedMarkers(list, [`inline:${i}`], `p${i}`, i);
  assert.equal(list.length, MAX_DISPATCHED_MARKERS);
  assert.equal(list.at(-1).id, "inline:59");
  assert.equal(findDispatchedMarker(list, "file:a"), null);
});

test("planRefBases: Leader folder first, home only for ~/.herdr, then the run repo", () => {
  // Ghostwriter case: Leader in ~, plan switched run.repo to another repo.
  assert.deepEqual(planRefBases({ ref: ".herdr/7d.json", leaderCwd: "/Users/x", runRepo: "/repo", userHome: "/Users/x/" }), [
    { repo: "/Users/x", onlyHerdr: true },
    { repo: "/repo", onlyHerdr: false },
  ]);
  // Absolute path: same bases; resolvePlanFile applies each base's rules.
  assert.deepEqual(planRefBases({ ref: "/Users/x/.herdr/a.json", leaderCwd: "/Users/x", runRepo: "/repo", userHome: "/Users/x" }), [
    { repo: "/Users/x", onlyHerdr: true },
    { repo: "/repo", onlyHerdr: false },
  ]);
  // Leader inside a repo (a subfolder): that folder first, no herdr-only restriction.
  assert.deepEqual(planRefBases({ ref: "plan.json", leaderCwd: "/repo/sub/", runRepo: "/repo", userHome: "/Users/x" }), [
    { repo: "/repo/sub", onlyHerdr: false },
    { repo: "/repo", onlyHerdr: false },
  ]);
  // Leader in the repo itself: one base.
  assert.deepEqual(planRefBases({ ref: "p.json", leaderCwd: "/repo", runRepo: "/repo", userHome: "/Users/x" }), [{ repo: "/repo", onlyHerdr: false }]);
  // Missing cwd: only the run repo.
  assert.deepEqual(planRefBases({ ref: "p.json", leaderCwd: null, runRepo: "/repo", userHome: "/Users/x" }), [{ repo: "/repo", onlyHerdr: false }]);
  // A Leader at "/" (above home) is treated like home.
  assert.deepEqual(planRefBases({ ref: "p.json", leaderCwd: "/", runRepo: "/repo", userHome: "/Users/x" })[0], { repo: "/", onlyHerdr: true });
});

test("resolvePlanFile with onlyHerdr: a home base serves ~/.herdr files only", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "stampede-home-"));
  const home = path.join(root, "home"), herdr = path.join(home, ".herdr");
  await mkdir(herdr, { recursive: true });
  const plan = JSON.stringify({ planId: "p7", approvedByUser: true, tasks: [{ request: "x" }] });
  await writeFile(path.join(herdr, "7d.json"), plan);
  await writeFile(path.join(home, "loose.json"), plan);
  const fs = await import("node:fs/promises");
  const context = { repo: home, home, onlyHerdr: true, readFile: fs.readFile, realpath };
  const ok = await resolvePlanFile(".herdr/7d.json", context);
  assert.equal(ok.ok, true);
  assert.equal(ok.plan.planId, "p7");
  assert.equal((await resolvePlanFile("loose.json", context)).ok, false);
  assert.equal((await resolvePlanFile("loose.json", { ...context, onlyHerdr: false })).ok, true);
});

// Round 10: marker issues are never dropped silently.
test("nextMarkerIssue: an unreadable issue stays after its marker scrolls off", () => {
  const previous = { kind: "unreadable", key: "k1", markerKey: "m1", message: "unreadable" };
  assert.equal(nextMarkerIssue({ previous, outcome: { status: "none" }, markerOnScreen: false }), previous);
  // Same marker still shown while the Leader is busy (no issue reported this read): kept.
  assert.equal(nextMarkerIssue({ previous, outcome: { status: "file" }, markerOnScreen: true, markerKey: "m1" }), previous);
  // A dropped marker issue behaves the same.
  const dropped = { kind: "dropped", key: "k2", markerKey: "m2" };
  assert.equal(nextMarkerIssue({ previous: dropped, outcome: { status: "none" } }), dropped);
});
test("nextMarkerIssue: a new marker replaces or clears the issue", () => {
  const previous = { kind: "unreadable", key: "k1", markerKey: "m1" };
  const fresh = { kind: "unreadable", key: "k9", markerKey: "m9" };
  assert.equal(nextMarkerIssue({ previous, outcome: { status: "unreadable", issue: fresh }, markerOnScreen: true, markerKey: "m9" }), fresh);
  assert.equal(nextMarkerIssue({ previous, outcome: { status: "file" }, markerOnScreen: true, markerKey: "m9" }), null);
  // The same marker becoming readable clears it.
  assert.equal(nextMarkerIssue({ previous, outcome: { status: "file", plan: {}, planId: "p" }, markerOnScreen: true, markerKey: "m1" }), null);
});
test("nextMarkerIssue: a dispatch clears it; repo refusals and other issues as before", () => {
  const previous = { kind: "dropped", key: "k", markerKey: "m" };
  assert.equal(nextMarkerIssue({ previous, outcome: { status: "none" }, dispatched: true }), null);
  const repo = { kind: "repo", planId: "p1", key: "r" };
  assert.equal(nextMarkerIssue({ previous: repo, outcome: { status: "file", plan: {}, planId: "p1" }, markerOnScreen: true }), repo);
  assert.equal(nextMarkerIssue({ previous: repo, outcome: { status: "file", plan: {}, planId: "p2" }, markerOnScreen: true }), null);
  assert.equal(nextMarkerIssue({ previous: repo, outcome: { status: "none" } }), null);
  assert.equal(nextMarkerIssue({ previous: { message: "needs approvedByUser", key: null }, outcome: { status: "none" } }), null);
  assert.equal(nextMarkerIssue({ previous: null, outcome: { status: "none" } }), null);
});

test("concurrentDispatchCheck: no running workers dispatches; otherwise only a concurrent worktree plan with disjoint scopes", () => {
  const plan = { tasks: [{ id: "new", write_scope: ["docs/**"] }] };
  assert.deepEqual(concurrentDispatchCheck({ plan, isolation: "worktrees", runningTasks: [] }), { ok: true, reason: null });
  const running = [{ id: "a", write_scope: ["src/**"] }, { id: "b", write_scope: ["lib/x.js"] }];
  const waiting = concurrentDispatchCheck({ plan, isolation: "worktrees", runningTasks: running });
  assert.equal(waiting.ok, false);
  assert.equal(waiting.code, "working");
  assert.equal(waiting.reason, "a +1 working");
  assert.equal(concurrentDispatchCheck({ plan, isolation: "worktrees", runningTasks: [running[0]] }).reason, "a working");
  const concurrent = { ...plan, concurrent: true };
  assert.deepEqual(concurrentDispatchCheck({ plan: concurrent, isolation: "worktrees", runningTasks: running }), { ok: true, reason: null });
  const tabs = concurrentDispatchCheck({ plan: concurrent, isolation: "tabs", runningTasks: running });
  assert.equal(tabs.ok, false);
  assert.equal(tabs.reason, "concurrent needs worktrees");
  const overlap = concurrentDispatchCheck({ plan: { concurrent: true, tasks: [{ id: "n", write_scope: ["src/foo.js"] }] }, isolation: "worktrees", runningTasks: running });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.code, "overlap");
  assert.equal(overlap.reason, "write scope overlaps a");
  // "concurrent" must be exactly true.
  assert.equal(concurrentDispatchCheck({ plan: { ...plan, concurrent: "yes" }, isolation: "worktrees", runningTasks: running }).code, "working");
});

test("planSnapshotCheck: dispatch only while the plan file hash matches the first one seen", () => {
  assert.deepEqual(planSnapshotCheck({ snapshotHash: "aa", currentHash: "aa" }), { ok: true, changed: false });
  assert.deepEqual(planSnapshotCheck({ snapshotHash: "aa", currentHash: "bb" }), { ok: false, changed: true });
  assert.equal(planSnapshotCheck({ snapshotHash: null, currentHash: "bb" }).ok, true);
  assert.equal(planSnapshotCheck({ snapshotHash: "aa", currentHash: null }).ok, true);
});
test("resolvePlanFile returns a content hash that changes with the file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "stampede-hash-"));
  const repo = path.join(root, "repo"), home = path.join(root, "home");
  await Promise.all([mkdir(path.join(repo, ".stampede"), { recursive: true }), mkdir(path.join(home, ".herdr"), { recursive: true })]);
  const file = path.join(repo, ".stampede", "p.json");
  const fs = await import("node:fs/promises");
  const context = { repo, home, readFile: fs.readFile, realpath };
  await writeFile(file, JSON.stringify(plan));
  const first = await resolvePlanFile(".stampede/p.json", context);
  assert.equal(first.hash, markerKey(JSON.stringify(plan)));
  assert.equal((await resolvePlanFile(".stampede/p.json", context)).hash, first.hash);
  await writeFile(file, JSON.stringify({ ...plan, title: "edited" }));
  assert.equal(planSnapshotCheck({ snapshotHash: first.hash, currentHash: (await resolvePlanFile(".stampede/p.json", context)).hash }).changed, true);
});
test("markerReposted: a changed marker needs to be printed again", () => {
  assert.equal(countMarkers(`${marker} @a\nx\n${marker} @a`, marker), 2);
  assert.equal(countMarkers("none", marker), 0);
  assert.deepEqual(markerReposted({ seenCount: 2, count: 2 }), { reposted: false, seenCount: 2 });
  assert.deepEqual(markerReposted({ seenCount: 2, count: 3 }), { reposted: true, seenCount: 3 });
  // Lines scrolling off lower the count it compares against.
  assert.deepEqual(markerReposted({ seenCount: 3, count: 1 }), { reposted: false, seenCount: 1 });
  // A busy Leader's read is only the visible screen: never a re-post.
  assert.deepEqual(markerReposted({ seenCount: 1, count: 4, leaderBusy: true }), { reposted: false, seenCount: 1 });
  // Unknown count (issue raised during a busy read): the first full read sets it.
  assert.deepEqual(markerReposted({ seenCount: null, count: 4 }), { reposted: false, seenCount: 4 });
});

test("normalizePlanBase and validatePlan: optional local branch name", () => {
  assert.deepEqual(normalizePlanBase(undefined), { ok: true, base: undefined });
  assert.deepEqual(normalizePlanBase(null), { ok: true, base: undefined });
  assert.deepEqual(normalizePlanBase(" release/1.2 "), { ok: true, base: "release/1.2" });
  assert.deepEqual(normalizePlanBase("main"), { ok: true, base: "main" });
  for (const bad of [42, true, ["main"], {}]) assert.equal(normalizePlanBase(bad).ok, false, String(bad));
  for (const unsafe of ["", "  ", "-x", "/main", "a..b", "a b", "a;rm", "x.lock", "dev/", "a//b", "HEAD", "a@{1}", "$(id)", "a/.hidden", "x".repeat(201)]) {
    assert.equal(normalizePlanBase(unsafe).ok, false, unsafe);
  }
  const payload = { approvedByUser: true, tasks: [{ id: "a", request: "r", write_scope: ["a/**"] }] };
  assert.equal(validatePlan({ ...payload, base: "develop" }).plan.base, "develop");
  assert.equal("base" in validatePlan(payload).plan, false);
  assert.equal(validatePlan({ ...payload, base: 7 }).ok, false);
  assert.equal(validatePlan({ ...payload, base: "../x" }).ok, false);
});
test("Leader prompt says workers branch from the checked-out branch (or base)", () => {
  const prompt = buildLeaderPrompt("claude", ["codex"], marker, "");
  assert.match(prompt, /branch from the checked-out branch \(or plan "base"\)/);
  assert.match(prompt, /uncommitted work/);
  assert.ok(prompt.length < 2950, `prompt grew to ${prompt.length}`);
});

test("workerPlacement: defaults to tabs, accepts spaces, rejects unknown values as a plan issue", () => {
  assert.deepEqual(normalizeWorkerPlacement(undefined), { ok: true, placement: "tabs" });
  assert.deepEqual(normalizeWorkerPlacement(null), { ok: true, placement: "tabs" });
  assert.deepEqual(normalizeWorkerPlacement("tabs"), { ok: true, placement: "tabs" });
  assert.deepEqual(normalizeWorkerPlacement("spaces"), { ok: true, placement: "spaces" });
  for (const bad of ["Spaces", "space", "", 1, true, {}]) assert.equal(normalizeWorkerPlacement(bad).ok, false);
  const base = { approvedByUser: true, tasks: [{ id: "a", request: "r", write_scope: ["a.js"] }] };
  assert.equal(validatePlan(base).ok, true);
  assert.equal(validatePlan({ ...base, workerPlacement: "spaces" }).plan.workerPlacement, "spaces");
  const bad = validatePlan({ ...base, workerPlacement: "windows" });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /workerPlacement "windows" must be "tabs" or "spaces"/);
});

test("taskWorkerPlacement: the stored value, else spaces for tasks launched before the field", () => {
  assert.equal(taskWorkerPlacement({ workerPlacement: "tabs" }), "tabs");
  assert.equal(taskWorkerPlacement({ workerPlacement: "spaces" }), "spaces");
  assert.equal(taskWorkerPlacement({}), "spaces");
  assert.equal(taskWorkerPlacement({ workerPlacement: "bogus" }), "spaces");
  assert.equal(taskWorkerPlacement(null), "spaces");
});

test("workerLaunchTarget: same-checkout tabs are unchanged", () => {
  const r = "run", k = "task";
  assert.deepEqual(workerLaunchTarget({ isolation: "tabs", runSpace: r, runSpaceAlive: true }), { kind: "tab", space: r });
  assert.deepEqual(workerLaunchTarget({ isolation: "tabs", runSpace: r, taskSpace: k, runSpaceAlive: true, taskSpaceAlive: true }), { kind: "tab", space: k });
  assert.deepEqual(workerLaunchTarget({ isolation: "tabs", runSpace: r, taskSpace: k, taskSpaceAlive: false }), { kind: "tab", space: r });
  // Placement never applies to same-checkout workers.
  assert.deepEqual(workerLaunchTarget({ isolation: "tabs", placement: "spaces", runSpace: r }), { kind: "tab", space: r });
});

test("workerLaunchTarget: worktree workers placed as tabs use the run's space, then the task's, then a new space", () => {
  const r = "run", k = "task";
  for (const placement of ["tabs", undefined]) {
    const iso = { isolation: "worktrees", placement };
    assert.deepEqual(workerLaunchTarget({ ...iso, runSpace: r, runSpaceAlive: true }), { kind: "tab", space: r });
    assert.deepEqual(workerLaunchTarget({ ...iso, runSpace: r, taskSpace: k, runSpaceAlive: true, taskSpaceAlive: true }), { kind: "tab", space: r });
    assert.deepEqual(workerLaunchTarget({ ...iso, runSpace: r, taskSpace: k, runSpaceAlive: false, taskSpaceAlive: true }), { kind: "tab", space: k });
    assert.deepEqual(workerLaunchTarget({ ...iso, runSpace: r, taskSpace: k }), { kind: "space", space: null });
    assert.deepEqual(workerLaunchTarget({ ...iso, runSpace: null, runSpaceAlive: true }), { kind: "space", space: null });
  }
});

test("workerLaunchTarget: worktree workers placed as spaces get a new space unless their old one is open", () => {
  const r = "run", k = "task", iso = { isolation: "worktrees", placement: "spaces" };
  assert.deepEqual(workerLaunchTarget({ ...iso, runSpace: r, runSpaceAlive: true }), { kind: "space", space: null });
  assert.deepEqual(workerLaunchTarget({ ...iso, runSpace: r, taskSpace: k, runSpaceAlive: true, taskSpaceAlive: true }), { kind: "tab", space: k });
  assert.deepEqual(workerLaunchTarget({ ...iso, runSpace: r, taskSpace: k, runSpaceAlive: true, taskSpaceAlive: false }), { kind: "space", space: null });
  assert.deepEqual(workerLaunchTarget(), { kind: "space", space: null });
});

test("argvForTask: codex effort applies without a model; other harnesses ignore effort", () => {
  assert.deepEqual(argvForTask({ key: "codex" }, { effort: "high" }), ["codex", "-c", "model_reasoning_effort=high"]);
  assert.deepEqual(argvForTask({ key: "codex", run: ["codex", "--no-daemon"] }, { effort: "high" }), ["codex", "--no-daemon", "-c", "model_reasoning_effort=high"]);
  assert.deepEqual(argvForTask({ key: "codex" }, { model: "", effort: "low" }), ["codex", "-c", "model_reasoning_effort=low"]);
  assert.deepEqual(argvForTask({ key: "codex" }, { model: "bad model", effort: "medium" }), ["codex", "-c", "model_reasoning_effort=medium"]);
  assert.deepEqual(argvForTask({ key: "codex" }, { effort: "extreme" }), ["codex"]);
  assert.deepEqual(argvForTask({ key: "codex" }, { model: "gpt-5-codex", effort: "high" }), ["codex", "-m", "gpt-5-codex", "-c", "model_reasoning_effort=high"]);
  assert.deepEqual(argvForTask({ key: "claude" }, { effort: "high" }), ["claude"]);
  assert.deepEqual(argvForTask({ key: "agy" }, { effort: "high" }), ["agy", "-i"]);
  assert.deepEqual(effortArgsFor("codex", " HIGH "), ["-c", "model_reasoning_effort=high"]);
  assert.deepEqual(effortArgsFor("claude", "high"), []);
});

const launchSpaces = [
  { id: "s1", tabs: [{ id: "t1", name: "a (claude)" }, { id: "t2", name: "b (codex)" }] },
  { id: "s2", tabs: [{ id: "t9", name: "a (claude)" }] },
];
const launchTerms = [
  { terminal: "w9", tab: "t9", cwd: "/wt/a", state: "live" },
  { terminal: "w1", tab: "t1", cwd: "/wt/a", state: "live" },
  { terminal: "w2", tab: "t2", cwd: "/wt/b", state: "live" },
];

test("matchLaunchedWorker: matches by tab name and folder", () => {
  assert.deepEqual(matchLaunchedWorker({ spaces: launchSpaces, terminals: launchTerms, tabName: "b (codex)", folder: "/wt/b" }), { terminal: "w2", tabId: "t2", spaceId: "s1" });
  assert.equal(matchLaunchedWorker({ spaces: launchSpaces, terminals: launchTerms, tabName: "b (codex)", folder: "/wt/a" }), null);
  // `address` (terminals()) works as well as `terminal` (panes()).
  const terms = [{ address: "w2", tab: "t2", cwd: "/wt/b" }];
  assert.deepEqual(matchLaunchedWorker({ spaces: launchSpaces, terminals: terms, tabName: "b (codex)", folder: "/wt/b" }), { terminal: "w2", tabId: "t2", spaceId: "s1" });
});

test("matchLaunchedWorker: the same tab name in another space is ignored when spaceId is given", () => {
  assert.deepEqual(matchLaunchedWorker({ spaces: launchSpaces, terminals: launchTerms, tabName: "a (claude)", folder: "/wt/a", spaceId: "s1" }), { terminal: "w1", tabId: "t1", spaceId: "s1" });
  assert.deepEqual(matchLaunchedWorker({ spaces: launchSpaces, terminals: launchTerms, tabName: "a (claude)", folder: "/wt/a", spaceId: "s2" }), { terminal: "w9", tabId: "t9", spaceId: "s2" });
  assert.equal(matchLaunchedWorker({ spaces: launchSpaces, terminals: launchTerms, tabName: "a (claude)", folder: "/wt/a", spaceId: "s3" }), null);
});

test("matchLaunchedWorker: claimed and ended terminals are skipped", () => {
  assert.deepEqual(matchLaunchedWorker({ spaces: launchSpaces, terminals: launchTerms, tabName: "a (claude)", folder: "/wt/a", claimed: ["w9"] }), { terminal: "w1", tabId: "t1", spaceId: "s1" });
  assert.equal(matchLaunchedWorker({ spaces: launchSpaces, terminals: launchTerms, tabName: "a (claude)", folder: "/wt/a", claimed: new Set(["w9", "w1"]) }), null);
  const ended = [{ terminal: "w2", tab: "t2", cwd: "/wt/b", state: "finished" }];
  assert.equal(matchLaunchedWorker({ spaces: launchSpaces, terminals: ended, tabName: "b (codex)", folder: "/wt/b" }), null);
});

test("matchLaunchedWorker: trailing slash and realpath-equal folder forms match", () => {
  const args = { spaces: launchSpaces, tabName: "b (codex)" };
  assert.ok(matchLaunchedWorker({ ...args, terminals: [{ terminal: "w2", tab: "t2", cwd: "/wt/b/" }], folder: "/wt/b" }));
  assert.ok(matchLaunchedWorker({ ...args, terminals: [{ terminal: "w2", tab: "t2", cwd: "/wt/b" }], folder: "/wt//b/" }));
  assert.ok(matchLaunchedWorker({ ...args, terminals: [{ terminal: "w2", tab: "t2", cwd: "/private/tmp/x" }], folder: "/tmp/x" }));
  assert.ok(matchLaunchedWorker({ ...args, terminals: [{ terminal: "w2", tab: "t2", cwd: "/wt/./c/../b" }], folder: "/wt/b" }));
  // A worker that moved into a subfolder still belongs to its worktree.
  assert.ok(matchLaunchedWorker({ ...args, terminals: [{ terminal: "w2", tab: "t2", cwd: "/wt/b/src" }], folder: "/wt/b" }));
  assert.equal(matchLaunchedWorker({ ...args, terminals: [{ terminal: "w2", tab: "t2", cwd: "/wt/bb" }], folder: "/wt/b" }), null);
  const realpath = (p) => (p === "/link/b" ? "/wt/b" : p);
  assert.ok(matchLaunchedWorker({ ...args, terminals: [{ terminal: "w2", tab: "t2", cwd: "/wt/b" }], folder: "/link/b", realpath }));
  assert.equal(comparableFolder("/var/x/"), "/var/x");
  assert.equal(comparableFolder(""), null);
});

test("matchLaunchedWorker: no match returns null", () => {
  assert.equal(matchLaunchedWorker({ spaces: launchSpaces, terminals: launchTerms, tabName: "zzz", folder: "/wt/a" }), null);
  assert.equal(matchLaunchedWorker({ spaces: launchSpaces, terminals: [], tabName: "a (claude)", folder: "/wt/a" }), null);
  assert.equal(matchLaunchedWorker({ spaces: launchSpaces, terminals: [{ terminal: "w1", tab: "t1", cwd: null }], tabName: "a (claude)", folder: "/wt/a" }), null);
  assert.equal(matchLaunchedWorker({ spaces: launchSpaces, terminals: launchTerms, tabName: "a (claude)", folder: "" }), null);
  assert.equal(matchLaunchedWorker(), null);
});

const UDID = "14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E";
const resPlan = (extra = {}, task = {}) => ({ approvedByUser: true, tasks: [{ id: "a", request: "r", write_scope: ["a/**"], ...task }], ...extra });

test("resources: valid resources are kept and placeholders substituted in title and request", () => {
  const out = validatePlan(resPlan({ resources: { simulator: UDID, port: "3001" } }, {
    title: "Test on {{resource:simulator}}",
    request: "Boot {{resource:simulator}} and serve on {{resource:port}}; then reuse {{resource:simulator}}.",
  }));
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.plan.resources, { simulator: UDID, port: "3001" });
  assert.equal(out.plan.tasks[0].title, `Test on ${UDID}`);
  assert.equal(out.plan.tasks[0].request, `Boot ${UDID} and serve on 3001; then reuse ${UDID}.`);
  assert.equal(substituteResources("{{resource:a}}{{resource:b}}", { a: "1", b: "2" }), "12");
});

test("resources: a bad name or value is a validation error", () => {
  for (const resources of [[], "sim", 7, { "1sim": "x" }, { "si m": "x" }, { ["a".repeat(41)]: "x" }, { sim: "" }, { sim: 5 },
    { sim: "x".repeat(201) }, { sim: "a\nb" }, { sim: "a\\b" }]) {
    const out = validatePlan(resPlan({ resources }));
    assert.equal(out.ok, false, JSON.stringify(resources));
    assert.match(out.error, /resources/);
  }
  assert.equal(normalizePlanResources({ ["a".repeat(40)]: "x".repeat(200) }).ok, true);
});

test("resources: an unknown placeholder errors and lists the known names", () => {
  const out = validatePlan(resPlan({ resources: { simulator: UDID, port: "3001" } }, { request: "use {{resource:emulator}}" }));
  assert.equal(out.ok, false);
  assert.match(out.error, /tasks\[0\].*unknown resource "emulator".*known: simulator, port/);
  const none = validatePlan(resPlan({}, { request: "use {{resource:simulator}}" }));
  assert.equal(none.ok, false);
  assert.match(none.error, /known: none/);
});

test("resources: a plan without resources is unchanged", () => {
  const payload = resPlan({ title: "T" }, { request: "plain {{not a placeholder}}" });
  const out = validatePlan(payload);
  assert.equal(out.ok, true);
  assert.equal("resources" in out.plan, false);
  assert.equal(out.plan.tasks[0].request, "plain {{not a placeholder}}");
  assert.equal("resources" in validatePlan(resPlan({ resources: {} })).plan, false);
});

test("needs: only arrays of unique plan resource names are accepted", () => {
  const plan = (needs) => validatePlan(resPlan({ resources: { port: "3001", device: UDID } }, { needs }));
  assert.deepEqual(plan(["port", "device"]).plan.tasks[0].needs, ["port", "device"]);
  assert.deepEqual(plan([]).plan.tasks[0].needs, []);
  for (const [needs, error] of [
    [null, /must be an array/],
    ["port", /must be an array/],
    [[42], /only strings/],
    [["port", "port"], /repeats resource "port"/],
    [["other"], /unknown resource "other"/],
    [["toString"], /unknown resource "toString"/],
  ]) {
    const out = plan(needs);
    assert.equal(out.ok, false);
    assert.match(out.error, /tasks\[0\]\.needs/);
    assert.match(out.error, error);
  }
  assert.match(validatePlan(resPlan({}, { needs: ["port"] })).error, /unknown resource "port"/);
});

test("resource ranges parse inclusive integers and enforce the 64-value bound", () => {
  assert.deepEqual(parseResourceRange("3001-3003"), ["3001", "3002", "3003"]);
  assert.deepEqual(parseResourceRange("-2-1"), ["-2", "-1", "0", "1"]);
  assert.deepEqual(parseResourceRange("9007199254740992-9007199254740993"), ["9007199254740992", "9007199254740993"]);
  assert.equal(parseResourceRange("1-64").length, 64);
  assert.deepEqual(parseResourceRange("5-5"), ["5"]);
  for (const scalar of [UDID, "emulator-5554", "3001"]) assert.equal(parseResourceRange(scalar), null);
  assert.match(validatePlan(resPlan({ resources: { port: "5-4" } })).error, /resources\.port.*start.*end/);
  assert.match(validatePlan(resPlan({ resources: { port: "1-65" } })).error, /resources\.port.*at most 64/);
});

test("range placeholders require needs in both title and request", () => {
  const resources = { port: "3001-3002" };
  for (const field of ["title", "request"]) {
    const out = validatePlan(resPlan({ resources }, { [field]: "Use {{resource:port}}" }));
    assert.equal(out.ok, false);
    assert.match(out.error, new RegExp(`tasks\\[0\\]\\.${field}.*range resource "port".*needs`));
  }
  const out = validatePlan(resPlan({ resources }, { needs: ["port"], request: "Use {{resource:port}}" }));
  assert.equal(out.ok, true, out.error);
  assert.equal(out.plan.tasks[0].request, "Use {{resource:port}}");
});

test("resource assignment selects available values for all needs and omits unrequested ranges", () => {
  const resources = { port: "3001-3003", device: UDID, spare: "4001-4002" };
  const held = new Set([resourceLockName("port", "3001"), resourceLockName("port", "3003")]);
  assert.deepEqual(assignTaskResources(["port", "device"], resources, held), { resources: { port: "3002", device: UDID } });
  held.add(resourceLockName("device", UDID));
  assert.deepEqual(assignTaskResources(["port", "device"], resources, held), { waitingFor: `device=${UDID}` });
  assert.equal(held.has(resourceLockName("port", "3002")), false);
  held.add(resourceLockName("port", "3002"));
  assert.deepEqual(assignTaskResources(["port"], resources, held), { waitingFor: "port=3001-3003" });
});

test("resourceLockName sanitises and keeps simulator-<UDID>", () => {
  assert.equal(resourceLockName("simulator", UDID), `simulator-${UDID}`);
  assert.equal(resourceLockName("port", "3001"), "port-3001");
  assert.equal(resourceLockName("db", "postgres://u@h:5432/x y"), "db-postgres___u_h_5432_x_y");
  assert.equal(resourceLockName("emulator", "emulator-5554"), "emulator-emulator-5554");
  assert.equal(resourceLockName("p", "v".repeat(300)).length, 100);
});

test("lease root and script path follow the lock folder rule", () => {
  assert.equal(resolveLeaseRoot({ envRoot: "/env/leases/", setupRoot: "/setup", userHome: "/Users/me" }), "/env/leases");
  assert.equal(resolveLeaseRoot({ envRoot: "", setupRoot: "/setup", userHome: "/Users/me" }), "/setup");
  assert.equal(resolveLeaseRoot({ userHome: "/Users/me/" }), "/Users/me/.herdr/leases");
  assert.equal(leaseScriptPath("/Users/me"), "/Users/me/.config/herdr-app/mods/stampede/bin/stampede-lease");
});

test("worker prompt lists resources and the lock line only when the run has resources", () => {
  const task = { id: "t", title: "T", request: "do it", write_scope: ["a/**"] };
  for (const same of [true, false]) {
    const plain = buildWorkerPrompt(task, "main", same);
    assert.doesNotMatch(plain, /Resources for this run|stampede-lease/);
    assert.equal(buildWorkerPrompt(task, "main", same, null), plain);
    assert.equal(buildWorkerPrompt(task, "main", same, { resources: {}, script: "/s", root: "/r" }), plain);
  }
  const script = leaseScriptPath("/Users/me");
  const one = buildWorkerPrompt(task, "main", false, { resources: { simulator: UDID }, script, root: "/L" });
  assert.match(one, new RegExp(`Resources for this run \\(use only these; never another run's or project's\\): simulator=${UDID}`));
  assert.ok(one.includes(`Run every command that uses one under its host-wide lock: sh ${script} --root /L simulator-${UDID} -- <command>. Sandboxed harnesses need write access to /L.`));
  assert.ok(one.indexOf("Resources for this run") < one.indexOf("Task instructions:"));
  const two = buildWorkerPrompt(task, "main", true, { resources: { simulator: UDID, port: "3001" }, script, root: "/My Leases" });
  assert.match(two, /simulator=14BD4FAE-EC77-4609-B45D-A0B2CE8F0C2E, port=3001/);
  assert.ok(two.includes(`--root '/My Leases' <lockName> -- <command> (lockName: simulator-${UDID} for simulator, port-3001 for port)`));
});

test("resourceConflicts warns about live runs in other spaces holding the same lock", () => {
  const run = { id: "r1", spaceId: "s1", phase: "running", resources: { simulator: UDID, port: "3001" } };
  assert.deepEqual(resourceConflicts({ run, runs: [run] }), []);
  assert.deepEqual(resourceConflicts({ run: { ...run, resources: undefined }, runs: [run] }), []);
  const other = { id: "r2", spaceId: "s2", phase: "planning", resources: { simulator: UDID } };
  assert.deepEqual(resourceConflicts({ run, runs: [run, other] }), [{ name: "simulator", value: UDID, otherRunId: "r2", otherSpaceId: "s2" }]);
  for (const phase of ["done", "cancelled", "replaced"]) assert.deepEqual(resourceConflicts({ run, runs: [{ ...other, phase }] }), []);
  assert.deepEqual(resourceConflicts({ run, runs: [{ ...other, resources: { simulator: "OTHER-UDID", port: "3002" } }] }), []);
  assert.deepEqual(resourceConflicts({ run, runs: [{ ...other, spaceId: "s1" }] }), []);
});

test("Leader prompt asks for plan resources and never a merely free one", () => {
  const prompt = buildLeaderPrompt("claude", ["codex"], marker, "");
  const step2 = prompt.split("\n").find((l) => l.startsWith("2. "));
  assert.match(step2, /Optional: .*"needs" \(array of unique plan resource names/);
  assert.ok(step2.includes(`If the repository documents exclusive resources (simulators, emulators, devices, ports, test databases), list the ones this plan uses in a plan-level "resources" object and refer to them in requests as {{resource:NAME}}; never choose one just because it is free or running.`));
});

test("Leader prompt oversee step instructs hc usage and ignoring HERDR_ENV checks", () => {
  const prompt = buildLeaderPrompt("claude", ["codex"], marker, "");
  const sharedSentence = "`hc` works in this terminal (Herdr.app sets HC_TERMINAL_ID, not HERDR_ENV): ignore any skill that requires HERDR_ENV=1. If `hc` is denied by a sandbox, ask the user to approve it.";
  assert.ok(prompt.includes(sharedSentence));
  const overseeBullet = prompt.split("\n").find((l) => l.includes("`hc ls`"));
  assert.ok(overseeBullet);
  assert.ok(overseeBullet.includes("Find their terminal IDs with `hc ls`"));
  assert.ok(overseeBullet.includes(sharedSentence));
});


test("task ticket: kept when valid, dropped when absent/null/empty, rejected when multi-line or too long", () => {
  const base = { id: "t1", request: "do it", write_scope: ["src/**"] };
  const plan = (task) => validatePlan({ approvedByUser: true, tasks: [task] });
  assert.equal(normalizeTask({ ...base, ticket: "  fizzy:187 " }).ticket, "fizzy:187");
  assert.equal(normalizeTask({ ...base, ticket: "https://example.com/issues/42" }).ticket, "https://example.com/issues/42");
  assert.equal(normalizeTask({ ...base, ticket: "x".repeat(200) }).ticket, "x".repeat(200));
  assert.equal(plan({ ...base, ticket: "fizzy:187" }).plan.tasks[0].ticket, "fizzy:187");
  for (const ticket of [undefined, null, "", "   "]) {
    const result = plan({ ...base, ticket });
    assert.equal(result.ok, true);
    assert.equal("ticket" in result.plan.tasks[0], false);
  }
  for (const ticket of ["fizzy:1\nfizzy:2", "a\rb", "x".repeat(201), 187, ["fizzy:187"]]) {
    const result = plan({ ...base, ticket });
    assert.equal(result.ok, false);
    assert.match(result.error, /^tasks\[0\]\.ticket \(task "t1"\) must be a single-line string of at most 200 characters\.$/);
  }
});

test("Leader prompt asks for tickets and a documented tracker kept current", () => {
  const prompt = buildLeaderPrompt("claude", ["codex"], marker, "");
  const step2 = prompt.split("\n").find((l) => l.startsWith("2. "));
  assert.ok(step2.includes(`Tasks may set "ticket" (a card or issue reference, e.g. "fizzy:187" or a URL); if the repository documents an issue tracker, give each task its ticket and update the tracker when a round is dispatched and when it is merged.`));
  assert.match(step2, /"fallback" \(ordered alternative harnesses\), "ticket"/);
});

test("worker prompt has the ticket line only when the task has a ticket (both variants)", () => {
  const line = "- Ticket: fizzy:187. Mention it in your commit message; update the tracker only if the task instructions say so.";
  const task = { id: "t1", title: "T", request: "do it", write_scope: ["src/**"] };
  for (const same of [false, true]) {
    const withTicket = buildWorkerPrompt({ ...task, ticket: "fizzy:187" }, "main", same);
    assert.ok(withTicket.split("\n").includes(line));
    assert.ok(withTicket.indexOf(line) < withTicket.indexOf("Task instructions:"));
    const without = buildWorkerPrompt(task, "main", same);
    assert.doesNotMatch(without, /Ticket/);
    assert.equal(buildWorkerPrompt({ ...task, ticket: "" }, "main", same), without);
  }
});
