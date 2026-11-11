/**
 * @fileoverview Pure logic module managing Stampede runs in shared storage.
 * Free of gpui-kit, gpui-base, and herdr dependencies; all side effects are injected.
 */

export const RUNS_KEY = "stampede.runs";
export const ACTIVE_KEY = "stampede.active";
export const LEGACY_KEY = "stampede.active_run";

/**
 * @typedef {Object} Store
 * @property {function(string): any} get
 * @property {function(string, any): void} set
 * @property {function(string): void} [delete]
 */

/**
 * Safe helper to retrieve the runs dictionary from storage.
 * @param {Store} store
 * @returns {Record<string, any>}
 */
function getRunsMap(store) {
  if (!store || typeof store.get !== "function") return {};
  const data = store.get(RUNS_KEY);
  if (data && typeof data === "object") {
    return { ...data };
  }
  return {};
}

/**
 * Safe helper to retrieve the active run mapping by spaceId from storage.
 * @param {Store} store
 * @returns {Record<string, string>}
 */
function getActiveMap(store) {
  if (!store || typeof store.get !== "function") return {};
  const data = store.get(ACTIVE_KEY);
  if (data && typeof data === "object") {
    return { ...data };
  }
  return {};
}

/**
 * Moves a legacy active_run into runs and active[spaceId], then clears the legacy key.
 * It is idempotent and never overwrites an existing run with the same id.
 *
 * @param {Store} store
 */
export function migrateLegacy(store) {
  if (!store || typeof store.get !== "function" || typeof store.set !== "function") {
    return;
  }
  const legacy = store.get(LEGACY_KEY);
  if (!legacy || typeof legacy !== "object" || !legacy.id) {
    return;
  }

  const runs = getRunsMap(store);
  const active = getActiveMap(store);

  let updatedRuns = false;
  if (!runs[legacy.id]) {
    runs[legacy.id] = legacy;
    updatedRuns = true;
  }

  let updatedActive = false;
  if (legacy.spaceId != null && !active[legacy.spaceId]) {
    active[legacy.spaceId] = legacy.id;
    updatedActive = true;
  }

  if (updatedRuns) {
    store.set(RUNS_KEY, runs);
  }
  if (updatedActive) {
    store.set(ACTIVE_KEY, active);
  }

  store.set(LEGACY_KEY, null);
}

/**
 * Lists all runs stored in stampede.runs.
 *
 * @param {Store} store
 * @returns {Array<any>}
 */
export function listRuns(store) {
  if (!store || typeof store.get !== "function") return [];
  const runs = getRunsMap(store);
  return Object.values(runs);
}

/**
 * Gets a run by id.
 *
 * @param {Store} store
 * @param {string} id
 * @returns {any|null}
 */
export function getRun(store, id) {
  if (!store || typeof store.get !== "function" || id == null) return null;
  const runs = getRunsMap(store);
  return runs[id] ?? null;
}

/**
 * Gets the active run for a given spaceId.
 *
 * @param {Store} store
 * @param {string|number} spaceId
 * @returns {any|null}
 */
export function runForSpace(store, spaceId) {
  if (!store || typeof store.get !== "function" || spaceId == null) return null;
  const active = getActiveMap(store);
  const runId = active[spaceId];
  if (!runId) return null;
  return getRun(store, runId);
}

/**
 * Upserts a run by id, never touching other runs.
 *
 * @param {Store} store
 * @param {any} run
 * @returns {any}
 */
export function putRun(store, run) {
  if (!store || typeof store.set !== "function") {
    throw new TypeError("store must implement set(key, value)");
  }
  if (!run || !run.id) {
    throw new TypeError("run must have an id");
  }
  const runs = getRunsMap(store);
  runs[run.id] = run;
  store.set(RUNS_KEY, runs);
  return run;
}

/**
 * Starts a run in a space.
 * If the space already has a run in phase planning or running and replace !== true,
 * return { ok: false, conflict: existingRun } and write nothing.
 * Never modifies another space's run.
 *
 * @param {Store} store
 * @param {any} run
 * @param {{ replace?: boolean }} [options]
 * @returns {{ ok: true } | { ok: false, conflict: any }}
 */
export function startRunInSpace(store, run, { replace = false } = {}) {
  if (!store || typeof store.set !== "function") {
    throw new TypeError("store must implement set(key, value)");
  }
  if (!run || !run.id) {
    throw new TypeError("run must have an id");
  }

  const spaceId = run.spaceId;
  if (spaceId != null) {
    const existing = runForSpace(store, spaceId);
    if (
      existing &&
      (existing.phase === "planning" || existing.phase === "running") &&
      replace !== true
    ) {
      return { ok: false, conflict: existing };
    }
  }

  putRun(store, run);

  if (spaceId != null) {
    const active = getActiveMap(store);
    active[spaceId] = run.id;
    store.set(ACTIVE_KEY, active);
  }

  return { ok: true };
}

/**
 * Marks a run as ended with the specified phase.
 *
 * @param {Store} store
 * @param {string} id
 * @param {string} [phase='done']
 * @returns {any|null}
 */
export function endRun(store, id, phase = "done") {
  if (!store || typeof store.set !== "function" || id == null) return null;
  const run = getRun(store, id);
  if (!run) return null;
  const updated = {
    ...run,
    phase: phase ?? "done",
    endedAt: run.endedAt ?? Date.now(),
  };
  putRun(store, updated);
  return updated;
}

/**
 * Returns runs whose phase is planning or running.
 *
 * @param {Store} store
 * @returns {Array<any>}
 */
export function pollableRuns(store) {
  return listRuns(store).filter(
    (r) => r && (r.phase === "planning" || r.phase === "running")
  );
}

/**
 * Checks whether a terminal entry is considered alive.
 *
 * @param {any} term
 * @returns {boolean}
 */
function isTerminalLive(term) {
  if (!term) return false;
  if (typeof term === "string") return true;
  if (term.live === false) return false;
  if (
    term.state === "finished" ||
    term.state === "dead" ||
    term.state === "killed" ||
    term.status === "gone"
  ) {
    return false;
  }
  return true;
}

/**
 * Resolves the terminal address for the leader of a run.
 * Prefer run.leaderTerminal if it is still live in terminals.
 * Otherwise fall back to the tab name inside run.spaceId only (older runs).
 * Return null if that is ambiguous, meaning two tabs with the same name.
 *
 * @param {any} run
 * @param {{ terminals?: Array<any>|Function, spaces?: Array<any>|Function, panes?: Array<any>|Function }} [context]
 * @returns {string|null}
 */
export function resolveLeaderTerminal(run, context = {}) {
  if (!run) return null;
  const { terminals = [], spaces = [], panes = [] } = context;

  const termList =
    typeof terminals === "function"
      ? terminals()
      : Array.isArray(terminals)
        ? terminals
        : [];
  const spaceList =
    typeof spaces === "function"
      ? spaces()
      : Array.isArray(spaces)
        ? spaces
        : [];
  const paneList =
    typeof panes === "function"
      ? panes()
      : Array.isArray(panes)
        ? panes
        : [];

  if (run.leaderTerminal) {
    const found = termList.find((t) => {
      if (!t) return false;
      if (typeof t === "string") return t === run.leaderTerminal;
      return t.address === run.leaderTerminal || t.id === run.leaderTerminal;
    });

    if (found && isTerminalLive(found)) {
      return typeof found === "string"
        ? found
        : found.address || found.id || run.leaderTerminal;
    }
  }

  // Fallback to tab name inside run.spaceId only
  if (!run.leaderTabName || run.spaceId == null) {
    return null;
  }

  const space = spaceList.find((s) => s && s.id === run.spaceId);
  if (!space || !Array.isArray(space.tabs)) {
    return null;
  }

  const matchingTabs = space.tabs.filter((t) => t && t.name === run.leaderTabName);
  if (matchingTabs.length !== 1) {
    // Ambiguous (> 1) or not found (0)
    return null;
  }

  const tab = matchingTabs[0];
  const pane = paneList.find((p) => p && p.tab === tab.id && p.terminal);
  return pane?.terminal ?? tab.terminal ?? null;
}

/**
 * Records read information on a run, returning a new run carrying lastRead info.
 *
 * @param {any} run
 * @param {{ at?: number, lines?: number|null, markerStatus?: string|null }} [info]
 * @returns {any}
 */
export function recordRead(run, { at = Date.now(), lines = null, markerStatus = null } = {}) {
  if (!run) return run;
  return {
    ...run,
    lastRead: {
      at,
      lines,
      markerStatus,
    },
  };
}

/**
 * Creates a new run object bound to an existing terminal (adopt: true),
 * used by the Adopt current pane flow.
 *
 * @param {Object} options
 * @param {string} options.terminal
 * @param {string|number|null} [options.spaceId]
 * @param {string|null} [options.repo]
 * @param {string|null} [options.repoName]
 * @param {string|null} [options.leaderKey]
 * @param {Array<string>} [options.workers]
 * @param {'tabs'|'worktrees'} [options.isolation]
 * @param {string|null} [options.token]
 * @returns {Object}
 */
export function adoptLeaderRun({
  terminal,
  spaceId = null,
  repo = null,
  repoName = null,
  leaderKey = null,
  workers = [],
  isolation = "worktrees",
  token = null,
} = {}) {
  const id = token || Math.random().toString(16).slice(2, 10);
  const marker = `STAMPEDE_PLAN_${id}:`;
  const derivedRepoName =
    repoName ??
    (typeof repo === "string" ? repo.split("/").filter(Boolean).pop() : null) ??
    "repo";

  return {
    id,
    marker,
    repo,
    repoName: derivedRepoName,
    spaceId: spaceId ?? null,
    leader: leaderKey ?? null,
    leaderKey: leaderKey ?? null,
    leaderTerminal: terminal ?? null,
    terminal: terminal ?? null,
    adopt: true,
    workers: Array.isArray(workers) ? [...workers] : [],
    isolation: isolation ?? "worktrees",
    phase: "planning",
    leaderTabName: null,
    dispatched: false,
    dispatchedPlanIds: [],
    lastPlanSignature: null,
    round: 0,
    tasks: [],
    history: [],
    startedAt: Date.now(),
  };
}
