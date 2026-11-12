import { test } from "node:test";
import assert from "node:assert/strict";
import { modelArgsFor, isValidModelName } from "./model-args.js";

test("model arguments map across supported harnesses and aliases", () => {
  assert.deepEqual(modelArgsFor("claude", " opus ").args, ["--model", "opus"]);
  assert.deepEqual(modelArgsFor("codex", "gpt-5", "high").args, ["-m", "gpt-5", "-c", "model_reasoning_effort=high"]);
  assert.deepEqual(modelArgsFor("codex", "gpt-5").args, ["-m", "gpt-5"]);
  assert.deepEqual(modelArgsFor("antigravity", "gemini-pro").args, ["--model", "gemini-pro"]);
  assert.deepEqual(modelArgsFor("claude", "", "low").args, []);
});

test("model argument validation and unsupported harness warning", () => {
  assert.equal(isValidModelName("model:1/a-b.c"), true);
  assert.equal(isValidModelName("bad model"), false);
  assert.equal(isValidModelName("x".repeat(81)), false);
  assert.deepEqual(modelArgsFor("codex", "bad model").args, []);
  assert.ok(modelArgsFor("custom", "model").warning);
});
