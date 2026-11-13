import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveLeaderFolder, focusedCwdIn, repoForFolder } from "./leader-folder.js";

test("focused cwd wins over space folder and home", () => {
  assert.equal(
    resolveLeaderFolder({ focusedCwd: "/repo/app", spaceFolder: "/Users/me", home: "/Users/me" }),
    "/repo/app",
  );
});

test("falls back to the space folder when there is no focused cwd", () => {
  assert.equal(resolveLeaderFolder({ focusedCwd: null, spaceFolder: "/repo", home: "/Users/me" }), "/repo");
  assert.equal(resolveLeaderFolder({ spaceFolder: "/repo", home: "/Users/me" }), "/repo");
});

test("falls back to home when neither focused cwd nor space folder is known", () => {
  assert.equal(resolveLeaderFolder({ focusedCwd: undefined, spaceFolder: null, home: "/Users/me" }), "/Users/me");
});

test("empty and blank strings are ignored", () => {
  assert.equal(resolveLeaderFolder({ focusedCwd: "", spaceFolder: "/repo", home: "/h" }), "/repo");
  assert.equal(resolveLeaderFolder({ focusedCwd: "  ", spaceFolder: "", home: "/h" }), "/h");
  assert.equal(resolveLeaderFolder({ focusedCwd: "", spaceFolder: "", home: "" }), null);
  assert.equal(resolveLeaderFolder(), null);
});

test("focusedCwdIn only uses focus inside the target space", () => {
  assert.equal(focusedCwdIn({ space: "s1", cwd: "/repo" }, "s1"), "/repo");
  assert.equal(focusedCwdIn({ space: "s2", cwd: "/repo" }, "s1"), null);
  assert.equal(focusedCwdIn({ space: "s1", cwd: null }, "s1"), null);
  assert.equal(focusedCwdIn({ space: "s1", cwd: "" }, "s1"), null);
  assert.equal(focusedCwdIn(null, "s1"), null);
  assert.equal(focusedCwdIn({ space: "s1", cwd: "/repo" }, null), "/repo");
});

test("repoForFolder prefers the detected repo root, else the folder", () => {
  assert.deepEqual(repoForFolder({ main: "/code/stampede", name: "stampede" }, "/code/stampede/sub"), {
    main: "/code/stampede",
    name: "stampede",
  });
  assert.deepEqual(repoForFolder(null, "/Users/me/scratch/"), { main: "/Users/me/scratch/", name: "scratch" });
  assert.deepEqual(repoForFolder(null, "/"), { main: "/", name: "repo" });
});
