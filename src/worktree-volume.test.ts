import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareWorktreeRoot } from "./worktree-volume.js";

function makeTempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "stampede-worktree-volume-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("prepareWorktreeRoot: creates <parent>/.stampede-worktrees/<repo-basename> and returns its real path", (t) => {
  const parent = makeTempDir(t);
  const repo = join(parent, "my-repo");
  mkdirSync(repo);

  const root = prepareWorktreeRoot(repo);
  const expected = join(realpathSync(parent), ".stampede-worktrees", "my-repo");

  assert.equal(root, expected);
  const info = lstatSync(root);
  assert.equal(info.isDirectory(), true);
  assert.equal(info.isSymbolicLink(), false);
  assert.equal(realpathSync(root), root);
});

test("prepareWorktreeRoot: second call reuses the existing worktree root", (t) => {
  const parent = makeTempDir(t);
  const repo = join(parent, "my-repo");
  mkdirSync(repo);

  const first = prepareWorktreeRoot(repo);
  const marker = join(first, "sentinel.txt");
  writeFileSync(marker, "keep");

  const second = prepareWorktreeRoot(repo);
  assert.equal(second, first);
  assert.equal(existsSync(marker), true);
});

test("prepareWorktreeRoot: resolves a symlinked repo path to the real repository", (t) => {
  const base = makeTempDir(t);
  const realParent = join(base, "real-parent");
  const linkParent = join(base, "link-parent");
  const realRepo = join(realParent, "real-repo");
  const linkRepo = join(linkParent, "link-repo");
  mkdirSync(realRepo, { recursive: true });
  mkdirSync(linkParent, { recursive: true });
  symlinkSync(realRepo, linkRepo);

  const root = prepareWorktreeRoot(linkRepo);
  const expected = join(realpathSync(realParent), ".stampede-worktrees", "real-repo");

  assert.equal(root, expected);
  assert.equal(existsSync(join(linkParent, ".stampede-worktrees")), false);
});

test("prepareWorktreeRoot: rejects a container directory that is a symlink", (t) => {
  const parent = makeTempDir(t);
  const repo = join(parent, "my-repo");
  const target = join(parent, "elsewhere");
  mkdirSync(repo);
  mkdirSync(target);
  symlinkSync(target, join(parent, ".stampede-worktrees"));

  assert.throws(() => prepareWorktreeRoot(repo), /not a regular directory/);
});

test("prepareWorktreeRoot: rejects a worktree root that is a symlink", (t) => {
  const parent = makeTempDir(t);
  const repo = join(parent, "my-repo");
  const container = join(parent, ".stampede-worktrees");
  const target = join(parent, "elsewhere");
  mkdirSync(repo);
  mkdirSync(container);
  mkdirSync(target);
  symlinkSync(target, join(container, "my-repo"));

  assert.throws(() => prepareWorktreeRoot(repo), /not a regular directory/);
});

test("prepareWorktreeRoot: rejects a regular file in place of the container", (t) => {
  const parent = makeTempDir(t);
  const repo = join(parent, "my-repo");
  mkdirSync(repo);
  writeFileSync(join(parent, ".stampede-worktrees"), "not a directory");

  assert.throws(() => prepareWorktreeRoot(repo), /not a regular directory/);
});

test("prepareWorktreeRoot: rejects an unwritable worktree root", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("cannot test unwritable directory when running as root");
    return;
  }

  const parent = makeTempDir(t);
  const repo = join(parent, "my-repo");
  const root = join(parent, ".stampede-worktrees", "my-repo");
  mkdirSync(repo);
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o555);
  try {
    assert.throws(() => prepareWorktreeRoot(repo), (err: unknown) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      return code === "EACCES" || code === "EPERM";
    });
  } finally {
    chmodSync(root, 0o755);
  }
});

test("prepareWorktreeRoot: supports repository paths containing spaces", (t) => {
  const base = makeTempDir(t);
  const parent = join(base, "parent with spaces");
  const repo = join(parent, "my repo name");
  mkdirSync(repo, { recursive: true });

  const root = prepareWorktreeRoot(repo);
  const expected = join(realpathSync(parent), ".stampede-worktrees", "my repo name");

  assert.equal(root, expected);
  assert.equal(lstatSync(root).isDirectory(), true);
});

test.skip("prepareWorktreeRoot: rejects cross-device worktree paths (cannot be exercised deterministically on a single temp volume)", () => {
  // Deterministic cross-device testing requires two distinct mounted filesystems
  // under os.tmpdir() without touching the host repository or requiring root privileges.
});
