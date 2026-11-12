import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type TaskContract } from "./contract.js";

const good = (over: Partial<TaskContract> = {}): TaskContract => ({
  id: "t1", title: "T", objective: "do it", depends_on: [], write_scope: ["src/a/**"],
  read_scope: ["docs/**"], acceptance_criteria: ["works"], validation_commands: ["npm test"],
  preferred_harness: "claude", required_skills: [], risk: "low", ...over,
});

test("accepts a good contract and a good set", () => {
  assert.deepEqual(validate(good()), []);
  assert.deepEqual(validate([good(), good({ id: "t2", depends_on: ["t1"] })]), []);
});

test("validates optional model plan fields", () => {
  assert.deepEqual(validate(good({ model: " gpt-5", effort: "medium", fallback_harnesses: ["agy"] })), []);
  assert.ok(validate(good({ model: "bad model" })).length > 0);
  assert.ok(validate(good({ effort: "extreme" as never })).length > 0);
  assert.ok(validate(good({ fallback_harnesses: [" "] })).length > 0);
});

test("rejects duplicate ids", () => {
  assert.match(validate([good(), good()]).join("\n"), /duplicate id/);
});

test("rejects empty or missing write_scope", () => {
  assert.match(validate(good({ write_scope: [] })).join("\n"), /write_scope must not be empty/);
  const { write_scope: _w, ...rest } = good();
  assert.match(validate(rest).join("\n"), /write_scope/);
});

test("rejects unsafe globs", () => {
  for (const g of ["/etc/**", "../x/**", "src/../../x", "**", "*", "**/*", "./", ".", "~/x", "C:\\x"]) {
    assert.ok(validate(good({ write_scope: [g] })).length > 0, `should reject ${g}`);
  }
});

test("write_scope needs literal first segment; ** only as whole segment", () => {
  for (const g of ["*/foo", "**/foo/**", "s*c/**", "src*/a", "[a]rc/x", "?rc/x", "src/a**b"]) {
    assert.ok(validate(good({ write_scope: [g] })).length > 0, `should reject ${g}`);
  }
  for (const g of ["src/**", "src/**/x.ts", "docs/*.md", "package.json"]) {
    assert.deepEqual(validate(good({ write_scope: [g] })), [], `should accept ${g}`);
  }
});

test("rejects unknown risk and missing fields", () => {
  assert.match(validate(good({ risk: "extreme" as never })).join("\n"), /unknown risk/);
  const { title: _t, ...rest } = good();
  assert.match(validate(rest).join("\n"), /title/);
  assert.ok(validate(null).length > 0);
});

test("rejects self dependency", () => {
  assert.match(validate(good({ depends_on: ["t1"] })).join("\n"), /depends on itself/);
});

test("validates task id against ^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$ and rejects traversal/odd chars", () => {
  for (const id of ["a", "task-001", "T_1.2-a", "A".repeat(40)]) {
    assert.deepEqual(validate(good({ id })), [], `should accept id '${id}'`);
  }
  for (const id of [
    "../x",
    "a/b",
    "a..b",
    "-lead",
    ".lead",
    "_lead",
    "has space",
    "semi;colon",
    "cmd$(x)",
    "a".repeat(41),
  ]) {
    assert.match(validate(good({ id })).join("\n"), /invalid id/, `should reject id '${id}'`);
  }
});
