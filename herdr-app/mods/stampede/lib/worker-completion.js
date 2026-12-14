/**
 * @fileoverview Pure logic for coordinator-owned worker completion notices: when every worker of a
 * round has settled, the dashboard sends the Leader one bounded summary (worker ids and statuses
 * only). Free of gpui-kit, gpui-base and herdr dependencies; main.js does the I/O.
 */

/** Statuses a worker can have for completion purposes. */
export const WORKER_STATUSES = Object.freeze(["done", "idle", "working", "blocked", "gone", "launch-error", "unknown", "waiting"]);

/** Clearly undelivered sends are retried at most this many times in all, then the notice fails. */
export const MAX_SEND_ATTEMPTS = 4;
/** First retry delay after a clearly undelivered send; doubles per attempt. */
export const RETRY_BASE_MS = 15_000;
/** A claim older than this (its dashboard went away before sending) may be taken over. */
export const CLAIM_STALE_MS = 15_000;
/** A dashboard sends only once its claim has stood this long without another dashboard taking it. */
export const CLAIM_SETTLE_MS = 2_000;
/** hc send waits for a person's draft (up to 60 s by default); give up waiting after this. */
export const SEND_TIMEOUT_MS = 100_000;
/** A "sending" notice older than this whose sender is gone is treated as possibly delivered. */
export const SENDING_STALE_MS = SEND_TIMEOUT_MS + 30_000;
/** At most this many worker ids are named in one summary; the rest are counted. */
export const MAX_SUMMARY_IDS = 24;
/** Hard cap on the summary text sent to the Leader. */
export const MAX_SUMMARY_CHARS = 1200;

/** Notice states in which no new notice is created for the run (one is in flight or needs a person). */
export const ACTIVE_NOTICE_STATES = Object.freeze(["pending", "sending", "failed", "uncertain"]);

const SHELLS = new Set(["sh", "bash", "zsh", "fish", "nu", "dash", "ksh", "tcsh", "csh", "pwsh", "powershell", "cmd", "login"]);

/**
 * The outcome of a round once every worker has settled, else null.
 *
 * @param {Array<{ id: string, status: string, settledTurn?: boolean }>} workers
 * @returns {{ finished: string[], stopped: string[] } | null}
 *   null for an empty array, or while any worker is working, blocked, unknown (or any status this
 *   function does not know), or idle without settledTurn === true. Otherwise done and settled idle
 *   workers are finished; gone and launch-error workers are stopped (never successful). Input order.
 */
export function workerRoundOutcome(workers) {
  if (!Array.isArray(workers) || workers.length === 0) return null;
  const finished = [];
  const stopped = [];
  for (const w of workers) {
    if (!w || typeof w !== "object") return null;
    const id = String(w.id);
    switch (w.status) {
      case "done":
        finished.push(id);
        break;
      case "idle":
        if (w.settledTurn !== true) return null;
        finished.push(id);
        break;
      case "gone":
      case "launch-error":
        stopped.push(id);
        break;
      default:
        // Waiting, working, blocked, unknown and unrecognised states keep the round open.
        return null;
    }
  }
  return { finished, stopped };
}

/**
 * Parses `hc ls --all --json` output into a Map of terminal address -> facts
 * ({ address, state, status, turn, agent, exit_code, reason }). Returns null when the output is not
 * a terminal list (callers then treat every worker as unknown).
 *
 * @param {string} text
 * @returns {Map<string, any> | null}
 */
export function parseTerminalFacts(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ""));
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.terminals) ? parsed.terminals : null;
  if (!list) return null;
  const map = new Map();
  for (const t of list) {
    if (!t || typeof t !== "object" || typeof t.address !== "string" || !t.address) continue;
    // A live terminal wins over a finished record with the same address.
    const prev = map.get(t.address);
    if (prev && prev.state === "live" && t.state !== "live") continue;
    map.set(t.address, t);
  }
  return map;
}

function isShellAgent(agent) {
  if (typeof agent !== "string" || !agent) return false;
  const base = agent.split("/").pop().replace(/^-/, "").toLowerCase();
  return SHELLS.has(base);
}

/** The launch time of a task's current attempt (dispatch, relaunch or failover), or null. */
export function taskAttemptLaunchedAt(task) {
  const times = [task?.launchedAt, task?.relaunchedAt, task?.switchedAt].filter((n) => typeof n === "number");
  return times.length ? Math.max(...times) : null;
}

/**
 * Identity of a task's current attempt: launch time plus terminal. A relaunch or failover changes
 * it, so a status or report that belongs to an earlier attempt never completes a newer one.
 */
export function attemptKey(task) {
  const at = taskAttemptLaunchedAt(task);
  const where = task?.launchError ? "launch-error" : (task?.terminal ?? "none");
  return `${at ?? "?"}|${where}`;
}

/**
 * A task's completion status from core terminal facts.
 *
 * - waiting: dispatch is queued until all required resources are free.
 * - launch-error: the worker was never opened.
 * - unknown: launch not confirmed (no terminal id yet, a switch/relaunch in progress, or launched
 *   within the grace period), the terminal id is not listed by the core (missing, never verified as
 *   exited), facts are unavailable, or the status is unrecognised.
 * - gone: the core reports the terminal finished (verified exit), or the harness verifiably left
 *   (a live terminal whose foreground program is a shell again, with no agent status, after a turn
 *   or after the launch grace period).
 * - done / idle / working / blocked: the harness's own status. settledTurn is true only when the
 *   current attempt's terminal has completed at least one turn (each attempt gets a new terminal,
 *   so every counted turn is post-launch).
 *
 * @param {any} task
 * @param {{ facts: Map<string, any> | null, pending?: boolean, switching?: boolean, now?: number, graceMs?: number }} ctx
 * @returns {{ status: string, settledTurn: boolean, reason?: string }}
 */
export function classifyWorker(task, { facts, pending = false, switching = false, now = Date.now(), graceMs = 60_000 } = {}) {
  if (!task) return { status: "unknown", settledTurn: false, reason: "no task" };
  if (task.resourceQueue) return { status: "waiting", settledTurn: false, reason: task.resourceQueue.waitingFor };
  if (task.resourceStarting) return { status: "unknown", settledTurn: false, reason: "worker launch in progress" };
  if (task.launchError) return { status: "launch-error", settledTurn: false };
  if (switching) return { status: "unknown", settledTurn: false, reason: "switch in progress" };
  if (typeof task.terminal !== "string" || !task.terminal.trim()) {
    return { status: "unknown", settledTurn: false, reason: pending ? "launch not confirmed yet" : "no terminal id" };
  }
  if (!facts) return { status: "unknown", settledTurn: false, reason: "terminal facts unavailable" };
  const f = facts.get(task.terminal.trim());
  if (!f) return { status: "unknown", settledTurn: false, reason: "terminal not listed" };
  if (f.state && f.state !== "live") return { status: "gone", settledTurn: false, reason: `terminal ${f.state}` };
  const turn = Number.isFinite(f.turn) ? f.turn : 0;
  const settledTurn = turn >= 1;
  switch (f.status) {
    case "working":
      return { status: "working", settledTurn: false };
    case "blocked":
      return { status: "blocked", settledTurn: false };
    case "done":
      return { status: "done", settledTurn };
    case "idle":
      return { status: "idle", settledTurn };
    case undefined:
    case null:
    case "": {
      const launchedAt = taskAttemptLaunchedAt(task);
      const pastGrace = launchedAt != null && now - launchedAt > graceMs;
      if (isShellAgent(f.agent) && (settledTurn || pastGrace)) {
        return { status: "gone", settledTurn: false, reason: "harness exited to the shell" };
      }
      return { status: "unknown", settledTurn: false, reason: "no agent status" };
    }
    default:
      return { status: "unknown", settledTurn: false, reason: `status ${f.status}` };
  }
}

/**
 * Whether the Leader terminal may be sent input now.
 * { ready: true } or { ready: false, reason, reachable, leaderDone? }.
 * `reachable` false means a person must look (gone, unlisted, or no harness status).
 */
export function leaderReadiness(facts, terminal) {
  if (!terminal) return { ready: false, reachable: false, reason: "Leader terminal not found" };
  if (!facts) return { ready: false, reachable: true, reason: "terminal facts unavailable" };
  const f = facts.get(terminal);
  if (!f) return { ready: false, reachable: false, reason: `Leader terminal ${terminal} is not listed` };
  if (f.state && f.state !== "live") return { ready: false, reachable: false, reason: `Leader terminal ${terminal} has ${f.state}` };
  switch (f.status) {
    case "idle":
      // hc refuses the send itself if the Leader leaves idle before typing.
      return { ready: true };
    case "done":
      // The core cannot atomically guard a send to done. Wait for an idle report.
      return { ready: false, reachable: true, leaderDone: true, reason: "Leader is marked done; Herdr only allows guarded sends when idle" };
    case "working":
      return { ready: false, reachable: true, reason: "Leader is working" };
    case "blocked":
      return { ready: false, reachable: true, reason: "Leader is blocked (waiting on a dialog)" };
    default:
      return { ready: false, reachable: false, reason: f.status ? `Leader status is ${f.status}` : "Leader reports no agent status" };
  }
}

/** hc exit codes and error kinds that mean nothing was typed. */
const UNDELIVERED_CODES = new Set([3, 7, 9, 10, 11]);
const UNDELIVERED_KINDS = new Set(["not_found", "needs_target", "blocked", "status_mismatch", "finished"]);

/**
 * Classifies an hc send result: "delivered" (exit 0), "undelivered" (hc refused before typing:
 * not_found, needs_target, blocked, status_mismatch, finished), or "ambiguous" (anything else,
 * including a timeout or a thrown call; the text may have been typed).
 *
 * @param {{ code?: number, stdout?: string, stderr?: string } | null} res
 * @param {{ timedOut?: boolean, error?: any }} [extra]
 * @returns {{ result: "delivered" | "undelivered" | "ambiguous", detail: string }}
 */
export function classifySendResult(res, { timedOut = false, error = null } = {}) {
  if (timedOut) return { result: "ambiguous", detail: "hc send did not finish in time" };
  if (error) return { result: "ambiguous", detail: `hc send failed: ${String(error?.message ?? error).slice(0, 160)}` };
  if (!res || typeof res.code !== "number") return { result: "ambiguous", detail: "hc send gave no exit code" };
  if (res.code === 0) return { result: "delivered", detail: "sent" };
  let kind = null;
  let message = "";
  for (const raw of [res.stderr, res.stdout]) {
    if (!raw) continue;
    try {
      const err = JSON.parse(String(raw).trim())?.error;
      if (err && typeof err === "object") {
        kind = typeof err.kind === "string" ? err.kind : null;
        message = typeof err.message === "string" ? err.message : "";
        break;
      }
    } catch {}
  }
  const detail = `hc send exit ${res.code}${kind ? ` (${kind})` : ""}${message ? `: ${message.slice(0, 160)}` : ""}`;
  if ((kind && UNDELIVERED_KINDS.has(kind)) || (!kind && UNDELIVERED_CODES.has(res.code))) {
    return { result: "undelivered", detail };
  }
  return { result: "ambiguous", detail };
}

/** Delay before retry number `attempts` (1-based) of a clearly undelivered notice. */
export function retryDelayMs(attempts) {
  const n = Math.max(1, Math.floor(attempts || 1));
  return Math.min(RETRY_BASE_MS * 2 ** (n - 1), 5 * 60_000);
}

function safeId(id) {
  return String(id ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 64) || "?";
}

function namedList(items, budget) {
  const shown = items.slice(0, budget);
  const rest = items.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
}

/**
 * The bounded, single-line summary sent to the Leader: worker ids and statuses only, never worker
 * terminal output.
 *
 * @param {{ round: number, workers: Array<{ id: string, status: string }>, finished: string[], stopped: string[] }} p
 */
export function buildCompletionSummary({ round, workers, finished, stopped }) {
  const statusOf = new Map((workers ?? []).map((w) => [String(w.id), String(w.status)]));
  const fin = (finished ?? []).map((id) => `${safeId(id)} (${safeId(statusOf.get(String(id)) ?? "done")})`);
  const stop = (stopped ?? []).map((id) => `${safeId(id)} (${safeId(statusOf.get(String(id)) ?? "gone")})`);
  const head = `[Stampede] All workers of round ${Number(round) || 1} have settled.`;
  // The instructions always survive; only the id lists shrink to fit MAX_SUMMARY_CHARS.
  const tail = [
    "Read each worker's report in its tab, check its commits and diff against the base branch (git log / git diff), then report the results to the user.",
    stop.length ? "Treat stopped workers as unsuccessful." : null,
    "Do not merge anything; wait for the user.",
  ].filter(Boolean).join(" ");
  const compose = (nFin, nStop) => [
    head,
    fin.length ? `Finished: ${namedList(fin, nFin)}.` : "Finished: none.",
    stop.length ? `Stopped without finishing: ${namedList(stop, nStop)}.` : null,
    tail,
  ].filter(Boolean).join(" ");
  let nFin = Math.min(fin.length, MAX_SUMMARY_IDS);
  let nStop = Math.min(stop.length, Math.max(1, MAX_SUMMARY_IDS - nFin));
  if (stop.length && nFin + nStop > MAX_SUMMARY_IDS) nFin = Math.max(1, MAX_SUMMARY_IDS - nStop);
  let text = compose(nFin, nStop);
  while (text.length > MAX_SUMMARY_CHARS && (nFin > 1 || nStop > 1)) {
    if (nFin >= nStop && nFin > 1) nFin--;
    else nStop--;
    text = compose(nFin, nStop);
  }
  return text.length > MAX_SUMMARY_CHARS ? `${head} ${fin.length} finished, ${stop.length} stopped. ${tail}` : text;
}

/** Stable identity of a notice: run, round and the exact worker attempts it reports. */
export function noticeKey(runId, round, entries) {
  return `${runId}:r${round}:${(entries ?? []).map((e) => `${e.id}@${e.attempt}`).join(",")}`;
}

/** True when the notice blocks creating another one (in flight, or waiting on a person). */
export function isActiveNotice(notice) {
  return Boolean(notice) && ACTIVE_NOTICE_STATES.includes(notice.state);
}
