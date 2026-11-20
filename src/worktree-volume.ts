import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Use a sibling directory and fail closed when it lives on another device. */
export function prepareWorktreeRoot(repoPath: string): string {
  const repo = realpathSync(repoPath);
  const repoDevice = statSync(repo).dev;
  const parent = dirname(repo);
  const check = (path: string): void => {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Worktree path is not a regular directory: ${path}`);
    if (info.dev !== repoDevice) throw new Error(`Worktree path is on a different volume from the repository: ${path}`);
  };
  const ensure = (path: string): void => {
    try {
      mkdirSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    check(path);
  };
  check(parent);
  const container = join(parent, ".stampede-worktrees");
  ensure(container);
  const root = join(container, basename(repo));
  ensure(root);
  accessSync(root, constants.W_OK);
  return root;
}
