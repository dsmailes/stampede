import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, realpath } from "node:fs/promises";
import { extractPlanMarker, resolvePlanFile, resolveIsolation, findScopeOverlaps, buildLeaderPrompt, markerKey } from "./plan.js";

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
test("reads file marker", () => assert.deepEqual(extractPlanMarker(`${marker} @.stampede/p.json`, marker), { status: "file", ref: ".stampede/p.json" }));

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
  assert.match(prompt, /40 lines/);
  assert.match(prompt, /backslashes/);
  assert.match(prompt, /EXAMPLE/);
  assert.match(prompt, /isolation/);
  assert.equal(markerKey("x"), markerKey("x"));
  assert.notEqual(markerKey("x"), markerKey("y"));
});
