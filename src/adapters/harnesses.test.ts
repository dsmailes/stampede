import { test } from "node:test";
import assert from "node:assert/strict";
import { HARNESS_ALIASES, HERDR_HARNESS_KINDS, normalizeHarnessKind } from "./harnesses.js";
import { parseHarnessList, parseSingleHarness, resolveByToken, validateLeaderPlan } from "../console.js";

test("HARNESS_ALIASES maps antigravity to the Herdr agy kind", () => {
  assert.equal(HARNESS_ALIASES.antigravity, "agy");
  assert.ok((HERDR_HARNESS_KINDS as readonly string[]).includes(HARNESS_ALIASES.antigravity!));
});

test("normalizeHarnessKind trims, lowercases and resolves aliases", () => {
  assert.equal(normalizeHarnessKind("antigravity"), "agy");
  assert.equal(normalizeHarnessKind("  AntiGravity \n"), "agy");
  assert.equal(normalizeHarnessKind("agy"), "agy");
  assert.equal(normalizeHarnessKind(" Claude "), "claude");
});

test("normalizeHarnessKind leaves unknown/custom kinds unchanged apart from trim/lowercase", () => {
  assert.equal(normalizeHarnessKind("My-Custom-Agent"), "my-custom-agent");
  assert.equal(normalizeHarnessKind("  gemini "), "gemini");
  assert.equal(normalizeHarnessKind(""), "");
  // Prototype keys must not be treated as aliases.
  assert.equal(normalizeHarnessKind("constructor"), "constructor");
  assert.equal(normalizeHarnessKind("__proto__"), "__proto__");
});

test("resolveByToken resolves the antigravity alias to agy", () => {
  assert.equal(resolveByToken("antigravity"), "agy");
  assert.equal(resolveByToken(" ANTIGRAVITY "), "agy");
  assert.equal(resolveByToken("agy"), "agy");
  assert.equal(resolveByToken("definitely-not-a-harness"), null);
});

test("parseSingleHarness / parseHarnessList accept the antigravity alias", () => {
  assert.equal(parseSingleHarness("antigravity", "claude"), "agy");
  assert.deepEqual(parseHarnessList("claude, antigravity, agy", ["codex"]), ["claude", "agy"]);
});

test("validateLeaderPlan normalizes preferred_harness / harness aliases", () => {
  const check = validateLeaderPlan(
    {
      approvedByUser: true,
      tasks: [
        { id: "a", request: "do a", write_scope: ["src/a/**"], preferred_harness: "Antigravity" },
        { id: "b", request: "do b", write_scope: ["src/b/**"], harness: " antigravity " },
        { id: "c", request: "do c", write_scope: ["src/c/**"], preferred_harness: "Claude" },
        { id: "d", request: "do d", write_scope: ["src/d/**"] },
      ],
    },
    "codex",
  );
  assert.equal(check.ok, true);
  if (!check.ok) return;
  assert.deepEqual(
    check.plan.tasks.map((t) => t.harness),
    ["agy", "agy", "claude", "codex"],
  );
});
