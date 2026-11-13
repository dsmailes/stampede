// Where a Stampede Leader opens. Pure: no herdr/gpui imports, so node:test can load it.

function clean(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * The folder a Leader starts in: the focused pane's cwd, else the space's folder, else home.
 * Empty or blank strings count as missing. Returns null only when all three are missing.
 */
export function resolveLeaderFolder({ focusedCwd, spaceFolder, home } = {}) {
  return clean(focusedCwd) ?? clean(spaceFolder) ?? clean(home);
}

/**
 * The focused pane's cwd when it belongs to `spaceId`, else null.
 * `focus` is herdr's focused() result ({ space, cwd, ... } or null).
 * With no spaceId, any focus counts.
 */
export function focusedCwdIn(focus, spaceId) {
  if (!focus) return null;
  if (spaceId != null && focus.space != null && focus.space !== spaceId) return null;
  return clean(focus.cwd);
}

/**
 * The repo fields a run records, from detectRepo()'s result for `folder`.
 * Not a git repo (repo null): the folder itself, named after its last path part.
 */
export function repoForFolder(repo, folder) {
  const main = clean(repo?.main) ?? folder;
  const name = clean(repo?.name) ?? (String(main ?? "").split("/").filter(Boolean).pop() || "repo");
  return { main, name };
}
