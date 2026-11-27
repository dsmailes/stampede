import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PREPARE_WORKTREE_ROOT } from "./worktree-volume.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "stampede-worktree-volume-sh-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runPrepareWorktreeRoot(repoPath) {
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", PREPARE_WORKTREE_ROOT, "sh", repoPath], (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

test("PREPARE_WORKTREE_ROOT: creates <parent>/.stampede-worktrees/<repo-basename> and returns its real path", async (t) => {
  const parent = await makeTempDir(t);
  const repo = path.join(parent, "my-repo");
  await mkdir(repo);

  const res = await runPrepareWorktreeRoot(repo);
  assert.equal(res.code, 0, res.stderr);

  const root = res.stdout.trim();
  const expected = path.join(await realpath(parent), ".stampede-worktrees", "my-repo");
  assert.equal(root, expected);

  const info = await lstat(root);
  assert.equal(info.isDirectory(), true);
  assert.equal(info.isSymbolicLink(), false);
  assert.equal(await realpath(root), root);
});

test("PREPARE_WORKTREE_ROOT: second call reuses the existing worktree root", async (t) => {
  const parent = await makeTempDir(t);
  const repo = path.join(parent, "my-repo");
  await mkdir(repo);

  const first = await runPrepareWorktreeRoot(repo);
  assert.equal(first.code, 0, first.stderr);
  const firstRoot = first.stdout.trim();

  const marker = path.join(firstRoot, "sentinel.txt");
  await writeFile(marker, "keep");

  const second = await runPrepareWorktreeRoot(repo);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.stdout.trim(), firstRoot);
  await access(marker);
});

test("PREPARE_WORKTREE_ROOT: resolves a symlinked repo path to the real repository", async (t) => {
  const base = await makeTempDir(t);
  const realParent = path.join(base, "real-parent");
  const linkParent = path.join(base, "link-parent");
  const realRepo = path.join(realParent, "real-repo");
  const linkRepo = path.join(linkParent, "link-repo");
  await mkdir(realRepo, { recursive: true });
  await mkdir(linkParent, { recursive: true });
  await symlink(realRepo, linkRepo);

  const res = await runPrepareWorktreeRoot(linkRepo);
  assert.equal(res.code, 0, res.stderr);

  const expected = path.join(await realpath(realParent), ".stampede-worktrees", "real-repo");
  assert.equal(res.stdout.trim(), expected);
  await assert.rejects(access(path.join(linkParent, ".stampede-worktrees")));
});

test("PREPARE_WORKTREE_ROOT: rejects a container directory that is a symlink", async (t) => {
  const parent = await makeTempDir(t);
  const repo = path.join(parent, "my-repo");
  const target = path.join(parent, "elsewhere");
  await mkdir(repo);
  await mkdir(target);
  await symlink(target, path.join(parent, ".stampede-worktrees"));

  const res = await runPrepareWorktreeRoot(repo);
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /not a regular directory/);
});

test("PREPARE_WORKTREE_ROOT: rejects a worktree root that is a symlink", async (t) => {
  const parent = await makeTempDir(t);
  const repo = path.join(parent, "my-repo");
  const container = path.join(parent, ".stampede-worktrees");
  const target = path.join(parent, "elsewhere");
  await mkdir(repo);
  await mkdir(container);
  await mkdir(target);
  await symlink(target, path.join(container, "my-repo"));

  const res = await runPrepareWorktreeRoot(repo);
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /not a regular directory/);
});

test("PREPARE_WORKTREE_ROOT: rejects a regular file in place of the container", async (t) => {
  const parent = await makeTempDir(t);
  const repo = path.join(parent, "my-repo");
  await mkdir(repo);
  await writeFile(path.join(parent, ".stampede-worktrees"), "not a directory");

  const res = await runPrepareWorktreeRoot(repo);
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /not a regular directory/);
});

test("PREPARE_WORKTREE_ROOT: rejects an unwritable worktree root", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("cannot test unwritable directory when running as root");
    return;
  }

  const parent = await makeTempDir(t);
  const repo = path.join(parent, "my-repo");
  const root = path.join(parent, ".stampede-worktrees", "my-repo");
  await mkdir(repo);
  await mkdir(root, { recursive: true });
  await chmod(root, 0o555);
  try {
    const res = await runPrepareWorktreeRoot(repo);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /not writable/);
  } finally {
    await chmod(root, 0o755);
  }
});

test("PREPARE_WORKTREE_ROOT: supports repository paths containing spaces", async (t) => {
  const base = await makeTempDir(t);
  const parent = path.join(base, "parent with spaces");
  const repo = path.join(parent, "my repo name");
  await mkdir(repo, { recursive: true });

  const res = await runPrepareWorktreeRoot(repo);
  assert.equal(res.code, 0, res.stderr);

  const root = res.stdout.trim();
  const expected = path.join(await realpath(parent), ".stampede-worktrees", "my repo name");
  assert.equal(root, expected);
  assert.equal((await lstat(root)).isDirectory(), true);
});

test.skip("PREPARE_WORKTREE_ROOT: rejects cross-device worktree paths (cannot be exercised deterministically on a single temp volume)", () => {
  // Deterministic cross-device testing requires two distinct mounted filesystems
  // under os.tmpdir() without touching the host repository or requiring root privileges.
});
