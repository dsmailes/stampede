import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCommandArgv, runValidation } from "./validation.js";

test("parseCommandArgv: splits simple command and rejects shell metacharacters and traversal", () => {
  const ok = parseCommandArgv("  npm   run   test  ");
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.argv, ["npm", "run", "test"]);
    assert.equal(ok.normalized, "npm run test");
  }

  for (const bad of [
    "",
    "npm test; rm -rf /",
    "npm test && echo pwn",
    "npm test | cat",
    "npm test > out.txt",
    "npm $(whoami)",
    "npm `id`",
    'node -e "process.exit(0)"',
    "../bin/custom-runner",
  ]) {
    const res = parseCommandArgv(bad);
    assert.equal(res.ok, false, `expected '${bad}' to be rejected`);
  }
});

test("runValidation: refuses unapproved task commands without invoking runner", async () => {
  const executed: string[][] = [];
  const res = await runValidation(
    "/wt",
    ["npm test"],
    { allowedCommands: ["npm run lint"] },
    async (bin, args) => {
      executed.push([bin, ...args]);
      return { code: 0, stdout: "", stderr: "" };
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.reason, "unapproved_command");
  assert.equal(executed.length, 0);
});

test("runValidation: runs approved task commands + projectCommands and halts on first failure", async () => {
  const executed: string[] = [];
  const res = await runValidation(
    "/wt",
    ["npm run build"],
    {
      allowedCommands: ["npm run build"],
      projectCommands: ["npm test", "npm run lint"],
    },
    async (bin, args) => {
      const cmd = [bin, ...args].join(" ");
      executed.push(cmd);
      if (cmd === "npm test") return { code: 1, stdout: "", stderr: "1 test failed" };
      return { code: 0, stdout: "ok", stderr: "" };
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.reason, "command_failed");
  assert.equal(res.failedCommand, "npm test");
  assert.deepEqual(executed, ["npm run build", "npm test"]);
});
