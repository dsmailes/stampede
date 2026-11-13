import test from "node:test";
import assert from "node:assert/strict";
import { resolveWorkerRepo, isHomeFolder } from "./worker-folder.js";

const HOME = "/Users/me";

test("isHomeFolder ignores trailing slashes and rejects empty input", () => {
  assert.equal(isHomeFolder("/Users/me", HOME), true);
  assert.equal(isHomeFolder("/Users/me/", HOME), true);
  assert.equal(isHomeFolder("/Users/me", "/Users/me//"), true);
  assert.equal(isHomeFolder("/Users/me/proj", HOME), false);
  assert.equal(isHomeFolder("/Users/m", HOME), false);
  assert.equal(isHomeFolder("", HOME), false);
  assert.equal(isHomeFolder("/Users/me", ""), false);
  assert.equal(isHomeFolder(null, null), false);
});

test("plan repo wins and uses the main checkout root", () => {
  const res = resolveWorkerRepo({
    runRepo: "/Users/me/other",
    runRepoIsGit: true,
    planRepo: "/Users/me/proj/sub",
    planRepoDetected: { top: "/Users/me/proj", main: "/Users/me/proj", name: "proj" },
    userHome: HOME,
  });
  assert.deepEqual(res, { ok: true, repo: "/Users/me/proj", repoName: "proj", source: "plan" });
});

test("plan repo that is a linked worktree resolves to the main checkout", () => {
  const res = resolveWorkerRepo({
    runRepo: HOME,
    runRepoIsGit: false,
    planRepo: "/Users/me/.herdr/worktrees/proj/x",
    planRepoDetected: { top: "/Users/me/.herdr/worktrees/proj/x", main: "/Users/me/proj", name: "proj" },
    userHome: HOME,
  });
  assert.equal(res.ok, true);
  assert.equal(res.repo, "/Users/me/proj");
  assert.equal(res.source, "plan");
});

test("plan repo that is not a git repo is refused even when the Leader folder is a repo", () => {
  const res = resolveWorkerRepo({ runRepo: "/Users/me/proj", runRepoIsGit: true, planRepo: "/tmp/nope", planRepoDetected: null, userHome: HOME });
  assert.deepEqual(res, { ok: false, reason: `plan "repo" /tmp/nope is not a git repository` });
});

test("no plan repo: a git Leader folder is used", () => {
  const res = resolveWorkerRepo({ runRepo: "/Users/me/proj/", runRepoIsGit: true, userHome: HOME });
  assert.deepEqual(res, { ok: true, repo: "/Users/me/proj", repoName: "proj", source: "run" });
});

test("no plan repo and a non-git Leader folder is refused", () => {
  const res = resolveWorkerRepo({ runRepo: "/Users/me/notes", runRepoIsGit: false, planRepo: undefined, userHome: HOME });
  assert.deepEqual(res, { ok: false, reason: `Leader folder /Users/me/notes is not a git repository; add "repo" to the plan` });
});

test("home folder is refused in every branch", () => {
  const reason = `refusing to launch workers in the home folder ${HOME}`;
  assert.deepEqual(resolveWorkerRepo({ runRepo: `${HOME}/`, runRepoIsGit: true, userHome: HOME }), { ok: false, reason });
  assert.deepEqual(
    resolveWorkerRepo({ runRepo: "/x", runRepoIsGit: false, planRepo: HOME, planRepoDetected: { main: `${HOME}/`, name: "me" }, userHome: `${HOME}/` }),
    { ok: false, reason },
  );
  // A non-git home Leader folder reports the missing repo first.
  assert.equal(resolveWorkerRepo({ runRepo: HOME, runRepoIsGit: false, userHome: HOME }).reason, `Leader folder ${HOME} is not a git repository; add "repo" to the plan`);
});
