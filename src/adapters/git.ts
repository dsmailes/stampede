// Git ground-truth adapter. argv-only `git` (no shell), always scoped to a given worktree via -C.
// Used to verify worker output against reality instead of trusting self-reported results.
import { execFile } from "node:child_process";

export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type GitRunner = (argv: string[], opts?: { timeoutMs?: number }) => Promise<GitRunResult>;

export function defaultGitRunner(bin: string = process.env.GIT_BIN_PATH || "git"): GitRunner {
  return (argv, opts) =>
    new Promise((resolve) => {
      execFile(
        bin,
        argv,
        { timeout: opts?.timeoutMs, maxBuffer: 64 * 1024 * 1024, shell: false },
        (err, stdout, stderr) => {
          const code = err
            ? typeof (err as { code?: unknown }).code === "number"
              ? (err as { code: number }).code
              : 1
            : 0;
          resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    });
}

export class GitError extends Error {
  constructor(message: string, readonly argv: string[], readonly result: GitRunResult) {
    super(message);
    this.name = "GitError";
  }
}

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked" | "other";
export interface ChangedPath {
  /** Path relative to repo root (new path for renames). */
  path: string;
  status: ChangeStatus;
  /** Original path for renames/copies. */
  oldPath?: string;
}
export interface ScopeResult {
  inScope: string[];
  outOfScope: string[];
}
export interface CommitCheck {
  ok: boolean;
  /** Present when !ok. */
  reason?:
    | "invalid-sha"
    | "not-found"
    | "not-on-branch"
    | "branch-not-found"
    | "invalid-base"
    | "base-not-found"
    | "not-new-since-base"
    | "not-descendant-of-base";
  /** Full resolved SHA when the commit exists. */
  sha?: string;
}

export interface GitAdapter {
  changedPaths(worktree: string): Promise<ChangedPath[]>;
  /** Committed changes in `base...HEAD` (three-dot) plus uncommitted/untracked files. */
  changedPathsSince(worktree: string, base: string): Promise<ChangedPath[]>;
  diff(worktree: string, opts?: { nameOnly?: boolean; staged?: boolean; base?: string }): Promise<string>;
  currentBranch(worktree: string): Promise<string | undefined>;
  headSha(worktree: string): Promise<string>;
  /** With `base`, the commit must also NOT be reachable from base (i.e. genuinely new since base). */
  verifyCommit(worktree: string, sha: string, branch: string, base?: string): Promise<CommitCheck>;
  checkScope(changed: readonly (string | ChangedPath)[], writeScope: readonly string[]): ScopeResult;
}

// ---------- glob matching ----------
/** Supports `**` (any depth, incl. zero segments), `*` (within a segment), `?` (one non-slash char). */
export function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/^\.\//, "").replace(/\/+$/, "/**");
  let re = "^";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") {
      const wholeSeg = g[i + 1] === "*" && (i === 0 || g[i - 1] === "/") && (i + 2 >= g.length || g[i + 2] === "/");
      if (g[i + 1] === "*" && !wholeSeg) {
        i++; // `**` embedded in a segment behaves like a single `*`
        re += "[^/]*";
      } else if (wholeSeg) {
        i++;
        if (g[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(re + "$");
}

export function matchesScope(path: string, writeScope: readonly string[]): boolean {
  const p = path.replace(/^\.\//, "");
  return writeScope.some((g) => globToRegExp(g).test(p));
}

export function classifyScope(paths: readonly string[], writeScope: readonly string[]): ScopeResult {
  const inScope: string[] = [];
  const outOfScope: string[] = [];
  for (const p of paths) (matchesScope(p, writeScope) ? inScope : outOfScope).push(p);
  return { inScope, outOfScope };
}

// ---------- parsing ----------
function statusFromCode(c: string): ChangeStatus {
  switch (c) {
    case "A": return "added";
    case "M": case "T": return "modified";
    case "D": return "deleted";
    case "R": return "renamed";
    case "C": return "copied";
    default: return "other";
  }
}

/** Parse `git status --porcelain=v1 -z --untracked-files=all` output. */
export function parsePorcelainZ(out: string): ChangedPath[] {
  const parts = out.split("\0");
  const res: ChangedPath[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (e.length < 4) continue;
    const x = e[0]!;
    const y = e[1]!;
    const path = e.slice(3);
    if (x === "?" && y === "?") {
      res.push({ path, status: "untracked" });
      continue;
    }
    if (x === "!" ) continue;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const oldPath = parts[++i];
      res.push({ path, status: statusFromCode(x === "R" || x === "C" ? x : y), ...(oldPath ? { oldPath } : {}) });
      continue;
    }
    // Deleted/added in either column wins over modified; staged-add+worktree-modify stays added.
    const code = x === "D" || y === "D" ? "D" : x === "A" ? "A" : x !== " " ? x : y;
    res.push({ path, status: statusFromCode(code) });
  }
  return res;
}

const SHA_RE = /^[0-9a-fA-F]{7,64}$/;

/** Parse `git diff --name-status -z --no-renames` output (pairs of status, path). */
export function parseNameStatusZ(out: string): ChangedPath[] {
  const parts = out.split("\0");
  const res: ChangedPath[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const code = parts[i]!;
    const path = parts[i + 1]!;
    if (!code || !path) continue;
    res.push({ path, status: statusFromCode(code[0]!) });
  }
  return res;
}

export function createGitAdapter(run: GitRunner = defaultGitRunner()): GitAdapter {
  const git = (wt: string, args: string[]) => run(["-C", wt, ...args]);
  const must = async (wt: string, args: string[]): Promise<string> => {
    const argv = ["-C", wt, ...args];
    const r = await run(argv);
    if (r.code !== 0) throw new GitError(`git ${args[0]} failed: ${r.stderr.trim()}`, argv, r);
    return r.stdout;
  };

  return {
    async changedPaths(wt) {
      return parsePorcelainZ(await must(wt, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
    },
    async changedPathsSince(wt, base) {
      if (!base || base.startsWith("-")) throw new Error(`invalid base: ${base}`);
      const committed = parseNameStatusZ(await must(wt, ["diff", "--name-status", "-z", "--no-renames", `${base}...HEAD`, "--"]));
      const working = parsePorcelainZ(await must(wt, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
      const byPath = new Map<string, ChangedPath>();
      for (const c of [...committed, ...working]) byPath.set(c.path, c);
      return [...byPath.values()];
    },
    async diff(wt, opts = {}) {
      const args = ["diff", "--no-color", "--no-ext-diff"];
      if (opts.nameOnly) args.push("--name-only");
      if (opts.staged) args.push("--cached");
      // base is a revision; reject option-looking values.
      if (opts.base) {
        if (opts.base.startsWith("-")) throw new Error(`invalid base: ${opts.base}`);
        args.push(opts.base);
      }
      args.push("--");
      return must(wt, args);
    },
    async currentBranch(wt) {
      const r = await git(wt, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      if (r.code !== 0) return undefined; // detached HEAD
      return r.stdout.trim() || undefined;
    },
    async headSha(wt) {
      return (await must(wt, ["rev-parse", "HEAD"])).trim();
    },
    async verifyCommit(wt, sha, branch, base) {
      if (!SHA_RE.test(sha)) return { ok: false, reason: "invalid-sha" };
      if (branch.startsWith("-")) return { ok: false, reason: "branch-not-found" };
      if (base !== undefined && (base === "" || base.startsWith("-"))) return { ok: false, reason: "invalid-base" };
      const fr = await git(wt, ["check-ref-format", "--branch", branch]);
      if (fr.code !== 0 || fr.stdout.trim() !== branch) return { ok: false, reason: "branch-not-found" };
      const c = await git(wt, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
      if (c.code !== 0) return { ok: false, reason: "not-found" };
      const full = c.stdout.trim().toLowerCase();
      if (!full.startsWith(sha.toLowerCase())) return { ok: false, reason: "not-found" };
      const b = await git(wt, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
      if (b.code !== 0) return { ok: false, reason: "branch-not-found", sha: full };
      const a = await git(wt, ["merge-base", "--is-ancestor", full, `refs/heads/${branch}`]);
      if (a.code !== 0) return { ok: false, reason: "not-on-branch", sha: full };
      if (base !== undefined) {
        const bb = await git(wt, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
        if (bb.code !== 0) return { ok: false, reason: "base-not-found", sha: full };
        const baseSha = bb.stdout.trim();
        const r = await git(wt, ["merge-base", "--is-ancestor", full, baseSha]);
        if (r.code === 0) return { ok: false, reason: "not-new-since-base", sha: full };
        if (r.code !== 1) return { ok: false, reason: "base-not-found", sha: full };
        const desc = await git(wt, ["merge-base", "--is-ancestor", baseSha, full]);
        if (desc.code !== 0) return { ok: false, reason: "not-descendant-of-base", sha: full };
      }
      return { ok: true, sha: full };
    },
    checkScope(changed, writeScope) {
      const paths = changed.flatMap((c) =>
        typeof c === "string" ? [c] : c.oldPath ? [c.path, c.oldPath] : [c.path],
      );
      return classifyScope([...new Set(paths)], writeScope);
    },
  };
}
