// Which repo a Stampede round's workers launch in. Pure: no herdr/gpui imports, so node:test can load it.
// Rule: a worker never launches outside a git repo and never in the user's home folder.

function stripSlashes(path) {
  if (typeof path !== "string") return "";
  const p = path.trim();
  if (!p) return "";
  return p.replace(/\/+$/, "") || "/";
}

/** True when `path` is the home folder `userHome` (trailing slashes ignored). */
export function isHomeFolder(path, userHome) {
  const a = stripSlashes(path), b = stripSlashes(userHome);
  return Boolean(a) && Boolean(b) && a === b;
}

/**
 * The repo this round's workers use.
 * - planRepo set: it wins and must be a git repo (planRepoDetected = detectRepo result); the repo used
 *   is the main checkout's root (planRepoDetected.main).
 * - else the Leader's folder runRepo, when it is a git repo (runRepoIsGit).
 * - a resolved repo equal to the home folder is always refused.
 * Returns { ok: true, repo, repoName, source: "plan" | "run" } or { ok: false, reason }.
 */
export function resolveWorkerRepo({ runRepo, runRepoIsGit, planRepo, planRepoDetected, userHome } = {}) {
  let repo, source;
  if (typeof planRepo === "string" && planRepo.trim()) {
    const main = planRepoDetected && typeof planRepoDetected.main === "string" ? stripSlashes(planRepoDetected.main) : "";
    if (!main) return { ok: false, reason: `plan "repo" ${planRepo} is not a git repository` };
    repo = main;
    source = "plan";
  } else if (runRepoIsGit && stripSlashes(runRepo)) {
    repo = stripSlashes(runRepo);
    source = "run";
  } else {
    return { ok: false, reason: `Leader folder ${runRepo ?? "(unknown)"} is not a git repository; add "repo" to the plan` };
  }
  if (isHomeFolder(repo, userHome)) return { ok: false, reason: `refusing to launch workers in the home folder ${repo}` };
  const repoName = (source === "plan" && planRepoDetected?.name) || repo.split("/").filter(Boolean).pop() || "repo";
  return { ok: true, repo, repoName, source };
}
