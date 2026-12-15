import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { detectGitAccessDenied, gitAccessNotice, GIT_ACCESS_FIX_STEPS } from "./git-access.js";

describe("detectGitAccessDenied", () => {
  test("Claude Code tool output with the ⎿ glyph", () => {
    const screen = [
      "⏺ Bash(git log --oneline -1 && git push origin main)",
      "  ⎿  Error: Exit code 128",
      "     fatal: unable to access '.git/config': Operation not permitted",
      "",
      "⏺ Same error again.",
    ].join("\n");
    assert.deepEqual(detectGitAccessDenied(screen), {
      line: "fatal: unable to access '.git/config': Operation not permitted",
      path: ".git/config",
    });
  });

  test("absolute path and a shell prompt", () => {
    const r = detectGitAccessDenied(
      "$ git -C /Volumes/512SSD/GitHub/nightwatch status\nfatal: unable to access '/Volumes/512SSD/GitHub/nightwatch/.git/config': Operation not permitted\n$ ",
    );
    assert.equal(r?.path, "/Volumes/512SSD/GitHub/nightwatch/.git/config");
  });

  test("other git levels and messages without a quoted path", () => {
    assert.equal(
      detectGitAccessDenied("error: could not open '.git/index': Operation not permitted")?.path,
      ".git/index",
    );
    const r = detectGitAccessDenied("fatal: Unable to read current working directory: Operation not permitted");
    assert.equal(r?.path, null);
    assert.match(r?.line ?? "", /^fatal: Unable to read/);
  });

  test("strips ANSI colour codes", () => {
    assert.ok(detectGitAccessDenied("\x1b[31mfatal: unable to access '.git/config': Operation not permitted\x1b[0m"));
  });

  test("ignores diffs, code, prose and network URLs", () => {
    for (const screen of [
      "+  fatal: unable to access '.git/config': Operation not permitted",
      "-  fatal: unable to access '.git/config': Operation not permitted",
      "42 | fatal: unable to access '.git/config': Operation not permitted",
      "The error was \"fatal: unable to access '.git/config': Operation not permitted\" earlier.",
      "fatal: unable to access 'https://github.com/x/y.git/': Operation not permitted",
      "cat: .git/config: Operation not permitted",
      "everything is fine",
      "",
    ]) {
      assert.equal(detectGitAccessDenied(screen), null, screen);
    }
  });

  test("only looks at the newest lines", () => {
    const old = "fatal: unable to access '.git/config': Operation not permitted";
    const filler = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
    assert.equal(detectGitAccessDenied(`${old}\n${filler}`), null);
  });
});

describe("gitAccessNotice", () => {
  test("names who, the path and the core workaround", () => {
    const n = gitAccessNotice("Task seeds (claude)", "/Volumes/512SSD/wt/seeds", {
      line: "fatal: unable to access '.git/config': Operation not permitted",
      path: ".git/config",
    });
    assert.match(n.title, /git lost file access/);
    assert.match(n.body, /^Task seeds \(claude\): git was refused access to \.git\/config/);
    assert.match(n.body, /not the agent's sandbox/);
    assert.match(n.body, /hc exec git -C \/Volumes\/512SSD\/wt\/seeds <command>/);
    assert.match(n.body, /A new tab will not help/);
    assert.match(n.body, /1\. Wait until the agents are idle\./);
    assert.match(n.body, /2\. Run hc server stop, then hc server start/);
    assert.match(n.body, /3\. Press Relaunch all on the Stampede dashboard/);
    assert.match(n.body, /4\. Start the Leader agent again/);
    assert.equal(GIT_ACCESS_FIX_STEPS.length, 4);
  });

  test("works without a path or folder", () => {
    const n = gitAccessNotice("The Leader (codex)", null, { line: "x", path: null });
    assert.match(n.body, /git was refused file access/);
    assert.match(n.body, /hc exec git -C <repo> <command>/);
  });
});
