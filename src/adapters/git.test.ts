import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, unlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitAdapter, classifyScope, globToRegExp, parsePorcelainZ } from "./git.js";

const g = (cwd: string, ...a: string[]) =>
  execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "stampede-git-")));
  g(dir, "init", "-q", "-b", "main");
  g(dir, "config", "user.email", "t@example.com");
  g(dir, "config", "user.name", "t");
  g(dir, "config", "commit.gpgsign", "false");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), "a\n");
  writeFileSync(join(dir, "src/b.ts"), "b\n");
  writeFileSync(join(dir, "README.md"), "r\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", "init");
  return dir;
}

test("changedPaths detects new/modified/deleted/staged; diff works", async () => {
  const dir = fixture();
  try {
    const git = createGitAdapter();
    assert.deepEqual(await git.changedPaths(dir), []);
    writeFileSync(join(dir, "src/a.ts"), "a2\n"); // modified
    unlinkSync(join(dir, "src/b.ts")); // deleted
    mkdirSync(join(dir, "new"));
    writeFileSync(join(dir, "new/c.ts"), "c\n"); // untracked
    writeFileSync(join(dir, "staged.ts"), "s\n");
    g(dir, "add", "staged.ts"); // staged add
    const by = Object.fromEntries((await git.changedPaths(dir)).map((c) => [c.path, c.status]));
    assert.deepEqual(by, {
      "src/a.ts": "modified",
      "src/b.ts": "deleted",
      "new/c.ts": "untracked",
      "staged.ts": "added",
    });
    assert.equal((await git.diff(dir, { nameOnly: true })).trim().split("\n").sort().join(","), "src/a.ts,src/b.ts");
    assert.match(await git.diff(dir), /\+a2/);
    assert.equal((await git.diff(dir, { staged: true, nameOnly: true })).trim(), "staged.ts");
    await assert.rejects(git.diff(dir, { base: "--output=x" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("branch, HEAD sha, and commit verification", async () => {
  const dir = fixture();
  try {
    const git = createGitAdapter();
    const head = await git.headSha(dir);
    assert.match(head, /^[0-9a-f]{40}$/);
    assert.equal(await git.currentBranch(dir), "main");
    assert.deepEqual(await git.verifyCommit(dir, head, "main"), { ok: true, sha: head });
    assert.equal((await git.verifyCommit(dir, head.slice(0, 8), "main")).ok, true);
    assert.equal((await git.verifyCommit(dir, head.slice(0, 6), "main")).reason, "invalid-sha"); // <7 hex
    assert.equal((await git.verifyCommit(dir, head, "bad..name")).reason, "branch-not-found");
    assert.equal((await git.verifyCommit(dir, head, "@{-1}")).reason, "branch-not-found");

    // bogus
    assert.equal((await git.verifyCommit(dir, "deadbeef".repeat(5), "main")).reason, "not-found");
    assert.equal((await git.verifyCommit(dir, "not-a-sha; rm", "main")).reason, "invalid-sha");
    assert.equal((await git.verifyCommit(dir, head, "nope")).reason, "branch-not-found");

    // commit on another branch is not reachable from main
    g(dir, "checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "f.txt"), "f\n");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "feat");
    const fsha = await git.headSha(dir);
    assert.equal(await git.currentBranch(dir), "feature");
    assert.equal((await git.verifyCommit(dir, fsha, "feature")).ok, true);
    const r = await git.verifyCommit(dir, fsha, "main");
    assert.deepEqual([r.ok, r.reason], [false, "not-on-branch"]);
    // ancestor of feature too
    assert.equal((await git.verifyCommit(dir, head, "feature")).ok, true);

    g(dir, "checkout", "-q", "--detach");
    assert.equal(await git.currentBranch(dir), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("changedPathsSince + verifyCommit base: new-since-base semantics", async () => {
  const dir = fixture();
  try {
    const git = createGitAdapter();
    const base = await git.headSha(dir);
    g(dir, "checkout", "-q", "-b", "work");
    writeFileSync(join(dir, "src/a.ts"), "a2\n");
    writeFileSync(join(dir, "src/new.ts"), "n\n");
    unlinkSync(join(dir, "src/b.ts"));
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "work");
    const commit = await git.headSha(dir);
    writeFileSync(join(dir, "dirty.txt"), "d\n"); // untracked
    writeFileSync(join(dir, "README.md"), "r2\n"); // uncommitted modify
    const by = Object.fromEntries((await git.changedPathsSince(dir, base)).map((c) => [c.path, c.status]));
    assert.deepEqual(by, {
      "src/a.ts": "modified",
      "src/new.ts": "added",
      "src/b.ts": "deleted",
      "dirty.txt": "untracked",
      "README.md": "modified",
    });
    await assert.rejects(git.changedPathsSince(dir, "--output=x"), /invalid base/);

    // genuinely new commit passes; the base commit itself is not new
    assert.deepEqual(await git.verifyCommit(dir, commit, "work", base), { ok: true, sha: commit });
    assert.equal((await git.verifyCommit(dir, base, "work", base)).reason, "not-new-since-base");
    assert.equal((await git.verifyCommit(dir, commit, "work", "--x")).reason, "invalid-base");
    assert.equal((await git.verifyCommit(dir, commit, "work", "nonexistent-ref")).reason, "base-not-found");
    // once base advances to include the commit, it is no longer new
    assert.equal((await git.verifyCommit(dir, commit, "work", commit)).reason, "not-new-since-base");

    // commit on an orphan/divergent branch that does NOT descend from base is rejected
    g(dir, "checkout", "-q", "--orphan", "rewound");
    writeFileSync(join(dir, "src/a.ts"), "orphan\n");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "orphan");
    const orphanSha = await git.headSha(dir);
    assert.equal((await git.verifyCommit(dir, orphanSha, "rewound", base)).reason, "not-descendant-of-base");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scope classification with globs", () => {
  const scope = ["src/**", "docs/*.md", "package.json"];
  const r = classifyScope(
    ["src/a.ts", "src/deep/er/b.ts", "docs/x.md", "docs/sub/y.md", "package.json", "other/package.json", "README.md"],
    scope,
  );
  assert.deepEqual(r.inScope, ["src/a.ts", "src/deep/er/b.ts", "docs/x.md", "package.json"]);
  assert.deepEqual(r.outOfScope, ["docs/sub/y.md", "other/package.json", "README.md"]);
  assert.ok(globToRegExp("**/*.ts").test("a.ts"));
  assert.ok(globToRegExp("**/*.ts").test("a/b/c.ts"));
  assert.ok(!globToRegExp("**/*.ts").test("a/b/c.js"));
  assert.ok(globToRegExp("src/").test("src/x/y"));
  assert.ok(!globToRegExp("src/*.ts").test("src/a/b.ts"));
  assert.ok(!globToRegExp("a.ts").test("axts"));
  assert.deepEqual(classifyScope(["x"], []).outOfScope, ["x"]);
  // `**` embedded in a segment is just `*`, not cross-directory
  assert.ok(!globToRegExp("src/a**b").test("src/a/x/b"));
  assert.ok(globToRegExp("src/a**b").test("src/axb"));
});

test("checkScope includes rename sources; mocked runner parse", async () => {
  const git = createGitAdapter(async () => ({ code: 0, stdout: "R  src/new.ts\0lib/old.ts\0 M src/m.ts\0", stderr: "" }));
  const ch = await git.changedPaths("/x");
  assert.deepEqual(ch, [
    { path: "src/new.ts", status: "renamed", oldPath: "lib/old.ts" },
    { path: "src/m.ts", status: "modified" },
  ]);
  const r = git.checkScope(ch, ["src/**"]);
  assert.deepEqual(r.outOfScope, ["lib/old.ts"]);
  assert.deepEqual(parsePorcelainZ(""), []);
});

test("git failure surfaces GitError", async () => {
  const git = createGitAdapter(async () => ({ code: 128, stdout: "", stderr: "fatal" }));
  await assert.rejects(git.headSha("/x"), /rev-parse failed/);
});
