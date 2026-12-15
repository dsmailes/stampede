// Stampede Mod for Herdr.app:
// - Dialog mode (Cmd+Shift+S / Start Stampede): Sign into harnesses, pick Leader & Worker pool, and start.
// - Live Dashboard mode (split pane beside Leader tab): Watches Leader for approved STAMPEDE_PLAN_<token>:,
//   automatically dispatches parallel workers (isolated git worktrees or same-checkout tabs), and shows live status.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import {
  knownAgents,
  spaces,
  panes,
  agents,
  terminals,
  run,
  exec,
  hc,
  home,
  theme,
  props,
  closeOverlay,
  openOverlay,
  notify,
  shared,
  setShared,
  focused,
  readTextFile,
} from "herdr";
import {
  extractPlanMarker,
  resolvePlanFile,
  markerKey,
  resolveIsolation,
  legacyIsolationGuess,
  findScopeOverlaps,
  canonicalPlanId,
  buildLeaderPrompt,
  buildWorkerPrompt,
  argvForTask,
  normalizeTask,
  normalizeHarnessKind,
  isValidModelName,
  normalizePlanRepo,
  cleanPlanRef,
  markerIdentity,
  findDispatchedMarker,
  addDispatchedMarkers,
  planRefBases,
  nextMarkerIssue,
  concurrentDispatchCheck,
  planSnapshotCheck,
  countMarkers,
  markerReposted,
  normalizePlanBase,
  normalizeWorkerPlacement,
  taskWorkerPlacement,
  workerLaunchTarget,
  matchLaunchedWorker,
  harnessBalanceNote,
  resolveLeaseRoot,
  leaseScriptPath,
  resourceConflicts,
  resourceLockName,
  formatResources,
  normalizePlanResources,
  normalizeTaskResources,
  scalarResources,
  assignTaskResources,
  taskResourceLockNames,
  substituteResources,
} from "./lib/plan.js";
import { resolveWorkerRepo, isHomeFolder } from "./lib/worker-folder.js";
import {
  migrateLegacy,
  getRun,
  putRun,
  runForSpace,
  startRunInSpace,
  endRun,
  pollableRuns,
  listRuns,
  resolveLeaderTerminal,
  recordRead,
  adoptLeaderRun,
} from "./lib/runs.js";
import { resolveLeaderFolder, focusedCwdIn, repoForFolder } from "./lib/leader-folder.js";
import { detectUsageLimit, createLimitBook, pickFallback } from "./lib/limits.js";
import { detectGitAccessDenied, gitAccessNotice, GIT_ACCESS_FIX_STEPS } from "./lib/git-access.js";
import {
  workerRoundOutcome,
  parseTerminalFacts,
  classifyWorker,
  attemptKey,
  leaderReadiness,
  classifySendResult,
  buildCompletionSummary,
  noticeKey,
  isActiveNotice,
  retryDelayMs,
  MAX_SEND_ATTEMPTS,
  CLAIM_STALE_MS,
  CLAIM_SETTLE_MS,
  SEND_TIMEOUT_MS,
  SENDING_STALE_MS,
} from "./lib/worker-completion.js";
import { diskPaths, diskCheck } from "./lib/disk.js";
import { PREPARE_WORKTREE_ROOT, CHECK_WORKTREE_TARGET } from "./lib/worktree-volume.js";

const SETUP_KEY = "stampede.setup";
/** All run state goes through lib/runs.js with this adapter (stampede.runs / stampede.active). */
const store = { get: (key) => shared(key), set: (key, value) => setShared(key, value) };
/** How long a resolved plan file result is reused before reading the file again. */
const PLAN_FILE_CACHE_MS = 10000;
/** Every awaited hc/exec/readTextFile on the poll and plan-resolve path gives up after this. */
const IO_TIMEOUT_MS = 20000;
/** A reading/dispatching guard older than this is cleared (with a warning) on the next poll. */
const GUARD_STALE_MS = 60000;
/** pollRun records why it skipped a read at most this often, so the store is not rewritten every tick. */
const SKIP_RECORD_MS = 10000;
/** How long the Leader terminal's live folder is reused before asking again. */
const LEADER_CWD_CACHE_MS = 30000;
/** Setup-dialog button that reopens or focuses the current space's run dashboard. */
const SHOW_DASHBOARD_LABEL = "Show dashboard";

/**
 * Rejects with a clear message when `promise` has not settled after `ms` (the mod runtime has no
 * setTimeout; cx.sleep is the timer). The underlying call is not cancelled, only no longer awaited.
 */
function withTimeout(cx, promise, what, ms = IO_TIMEOUT_MS) {
  if (!cx?.sleep) return promise;
  const timeout = cx.sleep(ms).then(() => {
    throw new Error(`${what} did not finish within ${Math.round(ms / 1000)} s`);
  });
  timeout.catch(() => {});
  return Promise.race([promise, timeout]);
}

// After tab.new / space.new without ids: look the worker up every 500 ms for up to ~10 s.
const LAUNCH_ID_RETRY_MS = 500;
const LAUNCH_ID_RETRIES = 20;
// A task with null ids launched this recently counts as running (its terminal may not be listed yet).
const LAUNCH_GRACE_MS = 60_000;
// Repair of tasks with null ids on poll: at most once per this long per run.
const ID_REPAIR_INTERVAL_MS = 10_000;
// Worker completion: core terminal facts (hc ls --all) are re-read at most this often, and a
// snapshot older than FACTS_FRESH_MS is never used to decide anything.
const FACTS_INTERVAL_MS = 5000;
const FACTS_FRESH_MS = 12_000;

function isLivePhase(phase) {
  return phase === "planning" || phase === "running";
}

/** The Leader prompt's format example (planId EXAMPLE) is echoed on screen; never dispatch it. */
function isReservedExample(plan, planId) {
  const id = String(planId ?? plan?.planId ?? "").trim().toUpperCase();
  return id === "EXAMPLE" || (typeof plan?.planId === "string" && plan.planId.trim().toUpperCase() === "EXAMPLE");
}

/**
 * What the run remembers of a marker it has seen but not dispatched (pendingMarker), so it can retry it
 * after the marker scrolls off a working Leader's screen. File markers keep their ref candidates;
 * inline ones keep the plan text. `key` identifies the marker.
 */
function pendingMemo(found) {
  if (found.status === "file") {
    const ref = cleanPlanRef(found.ref);
    if (!ref) return null;
    const refs = Array.isArray(found.refs) && found.refs.length ? found.refs : [found.ref];
    return { ref, refs, key: markerKey(`@${refs.join("|")}`) };
  }
  const text = found.status === "ok" ? JSON.stringify(found.plan) : found.status === "unreadable" ? String(found.snippet ?? "") : "";
  return text ? { text, key: markerKey(text) } : null;
}

const PLAN_CHANGED_MESSAGE = "Plan file changed after the marker was posted; print the marker again.";

/** markerIssue for a pendingMarker cleared without a dispatch (kind "dropped"; stays until another marker). */
function droppedIssue(pending, reason) {
  const where = pending.ref ? `@${pending.ref}` : String(pending.text ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  return {
    kind: "dropped",
    title: "Stampede plan marker dropped",
    message: `Plan marker dropped: ${reason}.`,
    detail: where,
    key: markerKey(`dropped:${pending.key}`),
    markerKey: pending.key,
    at: Date.now(),
    notify: true,
  };
}

/** markerIssue for a plan file whose content no longer matches the snapshot taken when its marker was first seen. */
function changedIssue(memoKey, ref, newHash, seenCount) {
  return {
    kind: "changed",
    title: "Stampede plan not dispatched",
    message: PLAN_CHANGED_MESSAGE,
    detail: ref ? `@${ref}` : null,
    key: markerKey(`changed:${memoKey}:${newHash ?? "unreadable"}`),
    markerKey: memoKey,
    seenCount: Number.isFinite(seenCount) ? seenCount : null,
    at: Date.now(),
    notify: true,
  };
}

/** Header text for a dispatch held by running workers: "<task> working since HH:MM", or the concurrent reason. */
function holdText(hold, since) {
  return hold.code === "working" && Number.isFinite(since) ? `${hold.reason} since ${clockTime(since)}` : hold.reason;
}

/** markerIdentity of a remembered pendingMarker (see pendingMemo). */
function memoIdentity(memo) {
  if (!memo) return null;
  if (memo.ref) return markerIdentity({ status: "file", ref: memo.ref });
  if (!memo.text) return null;
  try {
    return markerIdentity({ status: "ok", plan: JSON.parse(memo.text) });
  } catch {
    return null;
  }
}

/** Step 7: told to a Leader whose folder is not a git repo, so its plans set "repo". */
function notRepoSentence(folder) {
  return `Your folder ${folder} is not a git repository: put "repo": "<absolute repo path>" in every plan.`;
}

/** First non-empty line of a git error, trimmed. */
function firstLine(text) {
  return String(text ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
}

function newToken() {
  return Math.random().toString(16).slice(2, 10);
}

function ago(at) {
  if (!at) return "never";
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
}

function placeOfSpace(s, allPanes = panes()) {
  if (!s) return null;
  const tabIds = new Set((s.tabs ?? []).map((t) => t.id));
  return allPanes.find((p) => tabIds.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}

async function gitExec(cwd, args, on) {
  const r = await exec("git", args, { cwd, on });
  return {
    ok: r.code === 0,
    out: (r.stdout ?? "").trim(),
    err: (r.stderr ?? r.stdout ?? "").trim(),
  };
}

async function detectRepo(folder, on) {
  if (!folder) return null;
  const top = await gitExec(folder, ["rev-parse", "--show-toplevel"], on);
  const common = await gitExec(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
  if (!top.ok || !common.ok) return null;
  const main = common.out.endsWith("/.git") ? common.out.slice(0, -5) : common.out;
  return { top: top.out, main, name: main.split("/").pop() };
}

// ---------- folder-trust dialog parsing ----------
// Plain-JS port of parseTrustDialog in src/adapters/herdr.ts (keep the two in sync).
// src/fixtures/trust-dialogs.json is the shared test input for both parsers.
// Differences: also accepts a plain ">" cursor (Antigravity), and returns optionsStart
// (line index of the first option) so the UI can show the dialog text above the options.

const TRUST_NEGATIVE = /\b(no|exit|quit|cancel|don'?t|do not|deny|reject)\b/i;
const TRUST_POSITIVE = /\b(trust|proceed|continue)\b/i;
const TRUST_NUMBERED = /^\s*(?:([❯›▶→>])\s+)?(\d+)[.)]\s+(.+?)\s*$/;
const TRUST_GATE = /trust|safety check|do you want to (work|proceed)/i;

/** Unnumbered menus: exactly one cursor-marked line; options are the contiguous non-blank block around it. */
function parseUnnumberedTrustOptions(lines) {
  const markedIdx = [];
  lines.forEach((l, i) => {
    if (/^\s*[❯›▶→>]\s+\S/.test(l)) markedIdx.push(i);
  });
  if (markedIdx.length !== 1) return undefined;
  let a = markedIdx[0];
  let b = a;
  while (a > 0 && lines[a - 1].trim() !== "") a--;
  while (b < lines.length - 1 && lines[b + 1].trim() !== "") b++;
  const rows = lines.slice(a, b + 1).map((l, i) => ({
    num: i + 1,
    label: l.replace(/^\s*[❯›▶→>]?\s*/, "").trim(),
    marked: /^\s*[❯›▶→>]\s/.test(l),
  }));
  return { rows, start: a };
}

/**
 * Parse a folder-trust dialog from visible pane text; undefined if none.
 * Only the LAST block of consecutive numbered lines (numbered exactly 1..n) counts. Exactly one
 * cursor marker is required, otherwise selected/acceptKeys stay undefined (never guessed).
 */
function parseTrustDialog(text) {
  if (!text || !TRUST_GATE.test(text)) return undefined;
  const lines = text.split(/\r?\n/);
  let block = [];
  let blockStart = -1;
  let last = [];
  let lastStart = -1;
  let anyNumbered = false;
  lines.forEach((line, i) => {
    const m = TRUST_NUMBERED.exec(line);
    if (m) {
      anyNumbered = true;
      if (block.length === 0) blockStart = i;
      block.push({ num: Number(m[2]), label: m[3], marked: !!m[1] });
      last = block;
      lastStart = blockStart;
    } else block = [];
  });
  if (last.length < 2 || last.some((r, i) => r.num !== i + 1)) {
    // A malformed numbered menu is never reinterpreted as an unnumbered one.
    if (anyNumbered) return undefined;
    const un = parseUnnumberedTrustOptions(lines);
    if (!un || un.rows.length < 2) return undefined;
    last = un.rows;
    lastStart = un.start;
  }
  const options = last.map((r, i) => ({ index: i, label: r.label }));
  const marked = [];
  last.forEach((r, i) => {
    if (r.marked) marked.push(i);
  });
  const selected = marked.length === 1 ? marked[0] : undefined;
  const trusting = options.filter((o) => TRUST_POSITIVE.test(o.label) && !TRUST_NEGATIVE.test(o.label));
  const trustOption = trusting.length === 1 ? trusting[0].index : undefined;
  let acceptKeys;
  if (trustOption !== undefined && selected !== undefined && trustOption >= selected) {
    acceptKeys = [...Array(trustOption - selected).fill("down"), "enter"];
  }
  return { text, options, selected, trustOption, acceptKeys, optionsStart: lastStart };
}

function cleanScreenLine(l) {
  return l.replace(/^[\s│┃▏▕┆╎╭╮╰╯─]+/, "").replace(/[\s│┃▏▕┆╎╭╮╰╯─]+$/, "");
}

/** Up to `max` non-blank lines of dialog text directly above the options. */
function trustDialogExcerpt(dialog, max = 6) {
  if (!dialog) return [];
  const lines = dialog.text.split(/\r?\n/).slice(0, Math.max(0, dialog.optionsStart));
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    const c = cleanScreenLine(lines[i]);
    if (c) out.unshift(c);
  }
  return out;
}

/** The folder path shown in the dialog (nearest path-looking token above the options), or null. */
function trustDialogFolder(dialog) {
  if (!dialog) return null;
  const lines = dialog.text.split(/\r?\n/).slice(0, Math.max(0, dialog.optionsStart));
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 15; i--) {
    const m = /(?:^|[\s(:'"`])((?:~|\/)[^\s│┃'"`()]+)/.exec(cleanScreenLine(lines[i]));
    const p = m ? m[1].replace(/[.,:;?!]+$/, "") : "";
    if (p.length > 1 && p.includes("/")) return p;
  }
  return null;
}

const MAX_AUTO_TRUSTS_PER_TASK = 2;
/** Minimum gap between screen reads of one blocked worker. */
const TRUST_READ_INTERVAL_MS = 4000;

/** All conditions for auto-accepting a trust dialog; any doubt means no. */
function shouldAutoTrust({ enabled, dialog, task, sameCheckout, userHome, repoName, acceptedCount }) {
  if (enabled !== true) return false;
  if (!dialog || !Array.isArray(dialog.acceptKeys) || dialog.acceptKeys.length === 0) return false;
  if (sameCheckout) return false;
  if (!userHome || !repoName) return false;
  const wt = typeof task?.worktree === "string" ? task.worktree : "";
  if (!wt || wt.split("/").includes("..")) return false;
  const prefix = task.worktreeRoot
    ? `${task.worktreeRoot}/`
    : `${userHome.replace(/\/+$/, "")}/.herdr/worktrees/${repoName}/`;
  if (!wt.startsWith(prefix) || wt.length <= prefix.length) return false;
  return (acceptedCount ?? 0) < MAX_AUTO_TRUSTS_PER_TASK;
}

/** sh script: append /node_modules to $1 (info/exclude) only if missing, fixing a missing final newline. */
const ENSURE_EXCLUDE_SH =
  'f="$1"; mkdir -p "$(dirname "$f")" || exit 1; ' +
  'grep -qxF /node_modules "$f" 2>/dev/null && exit 0; ' +
  'if [ -s "$f" ] && [ -n "$(tail -c1 "$f")" ]; then printf "\\n" >> "$f"; fi; ' +
  'printf "/node_modules\\n" >> "$f"';

// ---------- models and usage limits ----------

/** Setup-view model chip presets per (normalized) worker harness; the chip cycles (default) -> presets -> back. */
const MODEL_PRESETS = Object.freeze({
  claude: ["opus", "sonnet", "haiku"],
  codex: ["gpt-5-codex", "gpt-5"],
  agy: [],
});
/** Minimum gap between usage-limit screen reads of one worker (and of the Leader). */
const LIMIT_READ_INTERVAL_MS = 15000;
const MAX_FAILOVER_SWITCHES_PER_TASK = 2;

/** { harness: model } with normalized harness keys and valid model names only. */
function sanitizeDefaultModels(obj) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) {
    const h = normalizeHarnessKind(k);
    const m = typeof v === "string" ? v.trim() : "";
    if (h && m && isValidModelName(m)) out[h] = m;
  }
  return out;
}

/** The chip's next value after `current`: null = harness default; `custom` stays in the cycle when not a preset. */
function nextDefaultModel(harness, current, custom) {
  const presets = MODEL_PRESETS[normalizeHarnessKind(harness)] ?? [];
  const list = [null, ...presets];
  if (custom && !presets.includes(custom)) list.push(custom);
  const idx = list.indexOf(current ?? null);
  return list[(idx + 1) % list.length];
}

/**
 * model/effort/fallback of one plan task. Uses lib/plan.js normalizeTask; if the task fails it for any
 * reason (dispatch tolerates more than validation does), validates the three fields on their own.
 */
function planTaskModelFields(t, harness, idx) {
  try {
    const n = normalizeTask(t, harness, idx);
    return { model: n.model, effort: n.effort, fallback: Array.isArray(n.fallback) ? n.fallback : [] };
  } catch {}
  const pref = normalizeHarnessKind(harness);
  const rawModel = typeof t?.model === "string" ? t.model.trim() : "";
  if (rawModel && !isValidModelName(rawModel)) warn(`task ${t?.id ?? idx}: ignoring invalid model "${rawModel}"`);
  const rawEffort = typeof t?.effort === "string" ? t.effort.trim().toLowerCase() : "";
  const rawFallback = t?.fallback ?? t?.fallback_harnesses ?? t?.fallbackHarnesses;
  const fallback = [];
  for (const f of Array.isArray(rawFallback) ? rawFallback : []) {
    const h = normalizeHarnessKind(f);
    if (h && h !== pref && !fallback.includes(h)) fallback.push(h);
  }
  return {
    model: rawModel && isValidModelName(rawModel) ? rawModel : undefined,
    effort: pref === "codex" && ["low", "medium", "high"].includes(rawEffort) ? rawEffort : undefined,
    fallback,
  };
}

/** Local HH:MM for a reset time, or null. */
function clockTime(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function resetText(resetAt) {
  const at = clockTime(resetAt);
  return at ? `resets ${at}` : "reset time unknown";
}

function warn(...args) {
  try {
    globalThis.console?.warn?.("[stampede]", ...args);
  } catch {}
}

export default class StampedeMod extends View {
  init(_props, cx) {
    this.agents = [];
    this.loadingAgents = true;
    this.repo = null;
    /** The folder the Leader will open in (setup view); may not be a git repo. */
    this.leaderFolder = null;
    this.error = "";
    this.statusMsg = "";
    this.busy = false;
    // Per-run guards (this view only); the shared run record carries the cross-view guards.
    // runId -> start time (ms); released in finally, and cleared by pollRun once older than GUARD_STALE_MS.
    this.dispatching = new Map();
    this.reading = new Map();
    this.planFileCache = {}; // `${runId}:${ref}` -> { at, result }
    this.remoteHomes = {}; // machine -> home folder on that machine
    this.leaderCwds = {}; // runId -> { at, terminal, cwd } (the Leader terminal's live folder)
    // Start/adopt waiting on the "Replace the run in this space?" confirm.
    this.pendingStart = null; // { kind: "start" | "adopt", run, conflict, ... }
    this.handle = cx.focus_handle();

    try {
      migrateLegacy(store);
    } catch (e) {
      warn("legacy run migration failed:", String(e));
    }

    const saved = shared(SETUP_KEY) ?? {};
    this.leader = typeof saved.leader === "string" ? saved.leader : "claude";
    this.workers = Array.isArray(saved.workers) && saved.workers.length ? [...saved.workers] : ["claude", "codex"];
    this.isolation = saved.isolation === "tabs" ? "tabs" : "worktrees";
    this.autoTrustWorktrees = saved.autoTrustWorktrees === true;
    this.autoFailover = saved.autoFailover === true;
    this.balanceHarnesses = saved.balanceHarnesses !== false;
    // Optional lock folder for resource leases; no setup UI yet, so it is only read and kept.
    this.leaseRoot = typeof saved.leaseRoot === "string" && saved.leaseRoot.trim() ? saved.leaseRoot.trim() : null;
    this.defaultModels = sanitizeDefaultModels(saved.defaultModels);
    // Typed (non-preset) defaults stay in the chip cycle for this session.
    this.customModels = { ...this.defaultModels };

    // Blocked-worker tracking (dashboard only), keyed by `${runId}:${taskId}`.
    this.trustCache = {}; // { at, pending, terminal, dialog, folder, excerpt }
    this.blockState = {}; // { notified }
    this.autoTrustCounts = {};
    // Usage-limit watch (dashboard only), keyed by `${runId}:${taskId}` / `${runId}:leader`.
    this.limitCache = {}; // { at, pending }
    this.switching = new Set();
    // Last null-id repair per run (ms), see repairWorkerIds.
    this.idRepairAt = new Map();
    // Worker completion notices (dashboard only). viewId identifies this dashboard in the run's
    // persisted claim, so two dashboards of one run never both send.
    this.viewId = `view-${newToken()}${newToken()}`;
    this.coreFacts = null; // { at, map } from hc ls --all --json
    this.coreFactsPending = false;
    this.noticeSends = new Set(); // notice keys this view is sending right now

    this.goalText = "";
    this.goalInput = InputState.new({
      placeholder: "Optional: describe what to build/fix (or leave blank to chat in the Leader tab)…",
    });
    this.goalInput.on("change", (_e, cx) => {
      this.goalText = this.goalInput.value();
      cx.notify();
    });
    this.goalInput.on("submit", (_e, cx) => this.startStampede(cx));

    cx.spawn(async (cx) => {
      await this.refreshContext(cx);
      this.pollRuns(cx);
    });

    cx.timer.every(2500, (cx) => {
      this.pollRuns(cx);
      // No focus-change event exists in the herdr API; re-detect the repo when focus moves.
      this.refreshRepoIfMoved(cx);
    });
  }

  /** The space this view acts on: the focused one, else the shown one. */
  currentSpace() {
    const all = spaces();
    const f = typeof focused === "function" ? focused() : null;
    return (f?.space && all.find((s) => s.id === f.space)) || all.find((s) => s.active) || all[0] || null;
  }

  /** The run a dashboard pane shows: the run id it was opened for, else the current space's run. */
  dashboardRun() {
    const p = props() ?? {};
    if (p.runId) return getRun(store, p.runId);
    const space = this.currentSpace();
    return space ? runForSpace(store, space.id) : null;
  }

  /**
   * The folder a Leader for `space` opens in: the focused pane's cwd (when it is in that space;
   * else the last one seen there, so focusing a mod pane does not lose it), then the space's
   * folder, then home.
   */
  leaderFolderFor(space) {
    const f = typeof focused === "function" ? focused() : null;
    let focusedCwd = focusedCwdIn(f, space?.id ?? null);
    if (focusedCwd) this.lastFocus = { space: space?.id ?? null, cwd: focusedCwd };
    else if (this.lastFocus && this.lastFocus.space === (space?.id ?? null)) focusedCwd = this.lastFocus.cwd;
    return resolveLeaderFolder({ focusedCwd, spaceFolder: placeOfSpace(space), home: home() });
  }

  /** Detects the repo the Leader would open in for `space` now; never trusts this.repo. */
  async resolveLeaderPlace(space) {
    const machine = space?.machine ?? null;
    const folder = this.leaderFolderFor(space);
    const detected = folder ? await detectRepo(folder, machine).catch(() => null) : null;
    return { space, machine, folder, detected, ...repoForFolder(detected, folder) };
  }

  /** Re-detects this.repo (shown in the setup view) for the current space and focus. */
  async refreshRepo(cx) {
    const space = this.currentSpace();
    const folder = this.leaderFolderFor(space);
    const key = `${space?.id ?? ""}\u0000${folder ?? ""}`;
    this.repoKey = key;
    const place = await this.resolveLeaderPlace(space);
    // A newer refresh may have started while this one awaited git.
    if (this.repoKey !== key) return;
    this.repo = place.detected;
    this.leaderFolder = place.main ?? place.folder ?? null;
    cx.notify();
  }

  /** Cheap per-tick check: only runs git when the focused space/folder changed. */
  refreshRepoIfMoved(cx) {
    if (props()?.mode === "dashboard") return;
    const space = this.currentSpace();
    const key = `${space?.id ?? ""}\u0000${this.leaderFolderFor(space) ?? ""}`;
    if (key === this.repoKey) return;
    this.refreshRepo(cx).catch((e) => warn("repo refresh failed:", String(e)));
  }

  async refreshContext(cx) {
    const machine = this.currentSpace()?.machine ?? null;
    try {
      const list = await knownAgents({ on: machine });
      this.agents = list;
      const installedKeys = list.filter((a) => a.installed).map((a) => a.key);
      if (installedKeys.length > 0) {
        if (!installedKeys.includes(this.leader)) {
          this.leader = installedKeys[0];
        }
        const validWorkers = this.workers.filter((w) => installedKeys.includes(w));
        this.workers = validWorkers.length > 0 ? validWorkers : installedKeys.slice(0, Math.min(2, installedKeys.length));
        this.saveSetup();
      }
    } catch (e) {
      this.error = `Could not inspect agents: ${String(e)}`;
    }
    this.loadingAgents = false;
    await this.refreshRepo(cx).catch((e) => warn("repo refresh failed:", String(e)));
    cx.notify();
  }

  saveSetup() {
    setShared(SETUP_KEY, {
      leader: this.leader,
      workers: this.workers,
      isolation: this.isolation,
      autoTrustWorktrees: this.autoTrustWorktrees === true,
      autoFailover: this.autoFailover === true,
      balanceHarnesses: this.balanceHarnesses !== false,
      defaultModels: { ...this.defaultModels },
      ...(this.leaseRoot ? { leaseRoot: this.leaseRoot } : {}),
    });
  }

  selectLeader(key, cx) {
    this.leader = key;
    this.saveSetup();
    cx.notify();
  }

  toggleWorker(key, cx) {
    if (this.workers.includes(key)) {
      if (this.workers.length > 1) {
        this.workers = this.workers.filter((k) => k !== key);
      }
    } else {
      this.workers = [...this.workers, key];
    }
    this.saveSetup();
    cx.notify();
  }

  toggleAutoTrust(cx) {
    this.autoTrustWorktrees = !this.autoTrustWorktrees;
    this.saveSetup();
    cx.notify();
  }

  toggleAutoFailover(cx) {
    this.autoFailover = !this.autoFailover;
    this.saveSetup();
    cx.notify();
  }

  toggleBalanceHarnesses(cx) {
    this.balanceHarnesses = !this.balanceHarnesses;
    this.saveSetup();
    cx.notify();
  }

  cycleDefaultModel(key, cx) {
    const h = normalizeHarnessKind(key);
    const next = nextDefaultModel(h, this.defaultModels[h] ?? null, this.customModels[h] ?? null);
    const models = { ...this.defaultModels };
    if (next) models[h] = next;
    else delete models[h];
    this.defaultModels = models;
    this.saveSetup();
    cx.notify();
  }

  /** The installed agent for a harness name (antigravity and agy are the same harness). */
  agentFor(harness) {
    const h = normalizeHarnessKind(harness);
    return (
      this.agents.find((a) => a.key === harness) ??
      this.agents.find((a) => normalizeHarnessKind(a.key) === h) ?? { key: harness, name: harness, run: [harness] }
    );
  }

  toggleIsolation(mode, cx) {
    this.isolation = mode;
    this.saveSetup();
    cx.notify();
  }

  signInHarness(agent, cx) {
    const activeSpace = spaces().find((s) => s.active) ?? spaces()[0];
    if (props()?.overlay) closeOverlay(props().overlay);
    run("tab.new", {
      name: `Sign in: ${agent.name}`,
      space: activeSpace?.id,
      argv: agent.run,
    });
    notify({
      title: `Opened ${agent.name}`,
      body: `Complete sign-in or folder trust in the "${agent.name}" tab.`,
      level: "info",
    });
    cx.notify();
  }

  /** Puts a run into its space; on a live run there, asks for confirmation first (pendingStart). */
  claimSpace(pending, replace, cx) {
    const existing = pending.run.spaceId != null ? runForSpace(store, pending.run.spaceId) : null;
    const res = startRunInSpace(store, pending.run, { replace: replace === true });
    if (!res.ok) {
      this.pendingStart = { ...pending, conflict: res.conflict };
      cx.notify();
      return false;
    }
    this.pendingStart = null;
    // The replaced run belongs to this same space: end it so it is no longer polled.
    if (existing && existing.id !== pending.run.id && isLivePhase(existing.phase)) {
      endRun(store, existing.id, "replaced");
    }
    return true;
  }

  confirmReplace(cx) {
    const pending = this.pendingStart;
    if (!pending) return;
    if (pending.kind === "adopt") this.adoptCurrentPane(cx, { replace: true, pending });
    else this.startStampede(cx, { replace: true, pending });
  }

  cancelReplace(cx) {
    this.pendingStart = null;
    cx.notify();
  }

  startStampede(cx, { replace = false, pending = null } = {}) {
    if (this.busy) return;
    this.error = "";
    if (pending) {
      this.launchStampede(cx, pending, replace);
      return;
    }
    // Resolve the Leader's folder and repo fresh (git runs async), then launch.
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let p = null;
      try {
        p = await this.buildStartPending();
      } catch (e) {
        this.error = `Could not start stampede: ${String(e)}`;
      } finally {
        this.busy = false;
      }
      if (!p) {
        cx.notify();
        return;
      }
      try {
        this.launchStampede(cx, p, replace);
      } catch (e) {
        this.error = `Could not start stampede: ${String(e)}`;
        cx.notify();
      }
    });
  }

  /** A "start" pending record for the current space, with its folder and repo detected now. */
  async buildStartPending() {
    const place = await this.resolveLeaderPlace(this.currentSpace());
    const activeSpace = place.space;
    const leaderAgent = this.agents.find((a) => a.key === this.leader) ?? {
      key: this.leader,
      name: this.leader,
      run: [this.leader],
    };
    const token = newToken();
    const marker = `STAMPEDE_PLAN_${token}:`;
    // Open in the repo root when the folder is in a git repo, else the folder itself.
    const folder = place.main;
    if (!folder) throw new Error("no folder to open the Leader in");
    this.repo = place.detected;
    this.leaderFolder = folder;
    return {
      kind: "start",
      leaderAgent,
      folder,
      prompt: place.detected
        ? buildLeaderPrompt(this.leader, this.workers, marker, this.goalText)
        : `${buildLeaderPrompt(this.leader, this.workers, marker, this.goalText)}\n\n${notRepoSentence(folder)}`,
      run: {
        id: token,
        marker,
        repo: place.main,
        repoName: place.name,
        spaceId: activeSpace?.id ?? null,
        machine: place.machine,
        leader: this.leader,
        workers: [...this.workers],
        isolation: this.isolation,
        phase: "planning",
        leaderTabName: `Leader (${leaderAgent.name})`,
        leaderTerminal: null,
        leaderTabId: null,
        dispatched: false,
        dispatchedPlanIds: [],
        notifiedMarkerKeys: [],
        lastPlanSignature: null,
        round: 0,
        tasks: [],
        history: [],
        startedAt: Date.now(),
      },
    };
  }

  /** Claims the space and opens the Leader tab for a "start" pending record. */
  launchStampede(cx, p, replace) {
    if (!this.claimSpace(p, replace, cx)) return;
    const newRun = p.run;

    // run() returns null, so find the Leader's tab/terminal by diffing the space's tabs.
    const spaceBefore = spaces().find((s) => s.id === newRun.spaceId);
    const tabsBefore = (spaceBefore?.tabs ?? []).map((t) => t.id);
    run("tab.new", {
      name: newRun.leaderTabName,
      space: newRun.spaceId ?? undefined,
      folder: p.folder,
      argv: argvForTask(p.leaderAgent),
      task: p.prompt,
    });
    const found = this.findNewLeaderTab(newRun, tabsBefore);
    const fresh = getRun(store, newRun.id) ?? newRun;
    putRun(store, {
      ...fresh,
      leaderTabId: found?.tabId ?? null,
      leaderTerminal: found?.terminal ?? null,
      // Kept until the terminal is captured, so a later poll can finish the capture.
      leaderTabsBefore: found?.terminal ? null : tabsBefore,
    });

    // Open the live Stampede dashboard split beside the Leader tab BEFORE closing the dialog overlay!
    run("pane.split", {
      direction: "right",
      mod: "stampede",
      props: { mode: "dashboard", runId: newRun.id },
    });

    if (props()?.overlay) closeOverlay(props().overlay);

    notify({
      title: `Stampede Leader (${p.leaderAgent.name}) Started`,
      body: "Approve the plan in the Leader tab; the Stampede pane on the right will launch workers automatically.",
      level: "info",
    });
    cx.notify();
  }

  /** The live run (planning/running) of the space the setup dialog acts on, or null. */
  liveRunHere() {
    const space = this.currentSpace();
    const r = space ? runForSpace(store, space.id) : null;
    return r && isLivePhase(r.phase) ? r : null;
  }

  /**
   * "Show dashboard": focuses the open dashboard of this space's live run, else opens one right of
   * the Leader's pane (a new tab in that space when the Leader pane is gone), then closes the dialog.
   * panes() names a mod pane's mod but not its props, so an open dashboard is recognised as a
   * stampede mod pane in the run's space, preferring the Leader's tab.
   */
  showDashboard(cx) {
    const r = this.liveRunHere();
    if (!r) {
      this.error = "No live Stampede run in this space.";
      cx.notify();
      return;
    }
    const allPanes = panes();
    const space = spaces().find((s) => s.id === r.spaceId);
    const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
    const leaderTerm = this.leaderTerminalOf(r);
    const leaderPane = leaderTerm ? allPanes.find((p) => p.terminal === leaderTerm) : null;
    const dashboards = allPanes.filter((p) => !p.terminal && p.mod === "stampede" && tabIds.has(p.tab));
    const existing = dashboards.find((p) => leaderPane && p.tab === leaderPane.tab) ?? dashboards[0] ?? null;
    const dashProps = { mode: "dashboard", runId: r.id };
    try {
      if (existing) {
        run("tab.select", { id: existing.tab });
        run("pane.focus", { pane: existing.pane });
      } else if (leaderPane) {
        run("pane.split", { direction: "right", pane: leaderPane.pane, mod: "stampede", props: dashProps });
      } else {
        run("tab.new", { name: "Stampede", space: r.spaceId ?? undefined, mod: "stampede", props: dashProps });
      }
    } catch (e) {
      this.error = `Could not show the dashboard: ${String(e?.message ?? e)}`;
      cx.notify();
      return;
    }
    // Same order as launchStampede: open the pane first, then close the dialog overlay.
    if (props()?.overlay) closeOverlay(props().overlay);
    cx.notify();
  }

  /** Adopt current pane as Leader: bind a run to the focused agent terminal; no new tab. */
  adoptCurrentPane(cx, { replace = false, pending = null } = {}) {
    if (this.busy) return;
    this.error = "";
    if (pending) {
      this.launchAdopt(cx, pending, replace);
      return;
    }
    const f = typeof focused === "function" ? focused() : null;
    const terminal = f?.terminal ?? null;
    const agent = terminal ? (typeof agents === "function" ? agents() : []).find((a) => a.address === terminal) : null;
    if (!terminal || !agent) {
      this.error = terminal
        ? `The focused pane (${terminal}) is not an agent terminal. Focus a running agent, then try again.`
        : "No focused terminal pane. Focus the agent pane you want as Leader, then try again.";
      cx.notify();
      return;
    }
    // Detect the adopted pane's repo fresh (git runs async), then adopt.
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let p = null;
      try {
        p = await this.buildAdoptPending(f, terminal, agent);
      } catch (e) {
        this.error = `Could not adopt ${terminal} as Leader: ${String(e)}`;
      } finally {
        this.busy = false;
      }
      if (!p) {
        cx.notify();
        return;
      }
      try {
        this.launchAdopt(cx, p, replace);
      } catch (e) {
        this.error = `Could not adopt ${terminal} as Leader: ${String(e)}`;
        cx.notify();
      }
    });
  }

  /** An "adopt" pending record for focused agent terminal `terminal`, its repo detected from its cwd. */
  async buildAdoptPending(f, terminal, agent) {
    const space = spaces().find((s) => s.id === (f.space ?? agent.space)) ?? this.currentSpace();
    const machine = space?.machine ?? null;
    // The adopted pane's own cwd decides the repo; a cached this.repo may be another space's.
    const folder = resolveLeaderFolder({ focusedCwd: f.cwd, spaceFolder: placeOfSpace(space), home: home() });
    if (!folder) throw new Error("no folder for the adopted Leader");
    const detected = await detectRepo(folder, machine).catch(() => null);
    const place = repoForFolder(detected, folder);
    this.repo = detected;
    this.leaderFolder = place.main;
    const leaderKey = agent.program?.key && agent.program.key !== "agent" ? agent.program.key : this.leader;
    const adopted = adoptLeaderRun({
      terminal,
      spaceId: space?.id ?? agent.space ?? null,
      repo: place.main,
      repoName: place.name,
      leaderKey,
      workers: [...this.workers],
      isolation: this.isolation,
      token: newToken(),
    });
    const p = {
      kind: "adopt",
      terminal,
      agentName: agent.program?.name ?? leaderKey,
      run: {
        ...adopted,
        machine,
        leaderTabName: agent.tab_name ?? null,
        leaderTabId: agent.tab ?? null,
        notifiedMarkerKeys: [],
      },
    };
    p.prompt = buildLeaderPrompt(leaderKey, p.run.workers, p.run.marker, this.goalText);
    if (!detected) p.prompt += `\n\n${notRepoSentence(folder)}`;
    return p;
  }

  /** Claims the space and sends the Leader prompt for an "adopt" pending record. */
  launchAdopt(cx, p, replace) {
    if (!this.claimSpace(p, replace, cx)) return;

    const terminal = p.terminal;
    Promise.resolve()
      .then(() => hc(["send", terminal, p.prompt]))
      .then((r) => {
        if (r && r.code !== 0) warn(`hc send to ${terminal} failed:`, (r.stderr ?? r.stdout ?? "").trim());
      })
      .catch((e) => warn(`hc send to ${terminal} failed:`, String(e)));

    if (props()?.overlay) closeOverlay(props().overlay);
    run("pane.split", {
      direction: "right",
      mod: "stampede",
      props: { mode: "dashboard", runId: p.run.id },
    });
    notify({
      title: `Stampede adopted ${p.agentName} (${terminal}) as Leader`,
      body: "The Leader prompt was sent to that pane; approve the plan there.",
      level: "info",
    });
    cx.notify();
  }

  /** The Leader tab created after tabsBefore (exactly one tab with the run's leaderTabName). */
  findNewLeaderTab(r, tabsBefore) {
    const space = spaces().find((s) => s.id === r.spaceId);
    if (!space || !Array.isArray(tabsBefore)) return null;
    const before = new Set(tabsBefore);
    const fresh = (space.tabs ?? []).filter((t) => !before.has(t.id) && t.name === r.leaderTabName);
    if (fresh.length !== 1) return null;
    const pane = panes().find((p) => p.tab === fresh[0].id && p.terminal);
    return { tabId: fresh[0].id, terminal: pane?.terminal ?? null };
  }

  /** Finishes the leader-terminal capture for runs whose terminal was not known at tab.new. */
  captureLeaderTerminal(r) {
    if (r.leaderTerminal || r.adopt) return r;
    let tabId = r.leaderTabId;
    let terminal = null;
    if (tabId) {
      terminal = panes().find((p) => p.tab === tabId && p.terminal)?.terminal ?? null;
    } else if (Array.isArray(r.leaderTabsBefore)) {
      const found = this.findNewLeaderTab(r, r.leaderTabsBefore);
      tabId = found?.tabId ?? null;
      terminal = found?.terminal ?? null;
    }
    if (!tabId && !terminal) return r;
    const fresh = getRun(store, r.id);
    if (!fresh) return r;
    const next = { ...fresh, leaderTabId: tabId, leaderTerminal: terminal, leaderTabsBefore: terminal ? null : fresh.leaderTabsBefore };
    putRun(store, next);
    return next;
  }

  leaderContext() {
    const terms = typeof terminals === "function" ? terminals() : [];
    // Without the core's terminal list, treat terminals shown in panes as live.
    const termList = terms.length ? terms : panes().filter((p) => p.terminal).map((p) => p.terminal);
    return { terminals: termList, spaces: spaces(), panes: panes() };
  }

  leaderTerminalOf(r) {
    return resolveLeaderTerminal(r, this.leaderContext());
  }

  /** Whether a task must carry forward, including queued tasks and workers holding resources. */
  isTaskRunning(r, task) {
    if (!task) return false;
    if (task.resourceQueue || (task.needs?.length && this.holdsTaskResources(r, task))) return true;
    if (task.launchError) return false;
    if (this.launchPending(r, task)) return true;
    const live = this.findWorkerLiveStatus(r, task);
    if (!live?.terminal || live.status !== "working") return false;
    const ag = (typeof agents === "function" ? agents() : []).find((a) => a.address === live.terminal);
    if (ag) return ag.status === "working";
    const term = (typeof terminals === "function" ? terminals() : []).find((x) => x.address === live.terminal || x.id === live.terminal);
    if (term) return term.status === "working";
    return panes().find((p) => p.terminal === live.terminal)?.status === "working";
  }

  runningTasks(r) {
    return (r?.tasks ?? []).filter((task) => this.isTaskRunning(r, task));
  }

  /** null when `plan` may be dispatched now, else concurrentDispatchCheck's { code, reason, tasks }. */
  dispatchHoldFor(r, plan) {
    const runningTasks = this.runningTasks(r);
    if (!runningTasks.length) return null;
    const check = concurrentDispatchCheck({ plan, isolation: resolveIsolation(r, plan), runningTasks });
    return check.ok ? null : check;
  }

  pollRuns(cx) {
    let runs = [];
    try {
      runs = pollableRuns(store);
    } catch (e) {
      warn("could not list runs:", String(e));
      return;
    }
    // A dashboard watches the blocked workers of the run it shows (never other dashboards' runs).
    if (props()?.mode === "dashboard") {
      const own = this.dashboardRun();
      try {
        this.watchBlockedWorkers(own, cx);
      } catch (e) {
        warn("blocked-worker watch failed:", String(e));
      }
      try {
        this.watchUsageLimits(own, cx);
      } catch (e) {
        warn("usage-limit watch failed:", String(e));
      }
      try {
        this.watchWorkerCompletion(own, cx);
      } catch (e) {
        warn("worker completion watch failed:", String(e));
      }
    }
    let repaired = false;
    for (const r of runs) {
      try {
        if (this.repairWorkerIds(r)) repaired = true;
      } catch (e) {
        warn(`worker id repair of run ${r?.id} failed:`, String(e));
      }
    }
    if (repaired) {
      try {
        runs = pollableRuns(store);
      } catch (e) {
        warn("could not list runs:", String(e));
        return;
      }
      cx.notify();
    }
    for (const r of runs) {
      try {
        this.resumeResourceQueue(r, cx);
        this.pollRun(r, cx);
      } catch (e) {
        warn(`poll of run ${r?.id} failed:`, String(e));
      }
    }
    if (runs.some((r) => r.phase === "running" && r.tasks?.length)) cx.notify();
  }

  /** Clears a reading/dispatching guard that has been held too long (a call that never settled). */
  expireStaleGuards(runId) {
    const now = Date.now();
    for (const [name, guard] of [["reading", this.reading], ["dispatching", this.dispatching]]) {
      const since = guard.get(runId);
      if (since != null && now - since > GUARD_STALE_MS) {
        warn(`run ${runId}: clearing the "${name}" guard held for ${Math.round((now - since) / 1000)} s`);
        guard.delete(runId);
      }
    }
  }

  /** Releases a guard only if it is still the one this caller took (a stale one may have been replaced). */
  releaseGuard(guard, runId, since) {
    if (guard.get(runId) === since) guard.delete(runId);
  }

  /** Notes on the run why this poll did not read the Leader (at most once per SKIP_RECORD_MS). */
  recordSkip(runId, reason) {
    const fresh = getRun(store, runId);
    if (!fresh || !isLivePhase(fresh.phase)) return;
    const last = fresh.lastRead ?? {};
    const now = Date.now();
    if (last.skippedAt && now - last.skippedAt < SKIP_RECORD_MS) return;
    putRun(store, { ...fresh, lastRead: { ...last, skipped: reason, skippedAt: now } });
  }

  pollRun(initial, cx) {
    const runId = initial.id;
    this.expireStaleGuards(runId);
    if (this.dispatching.has(runId)) return this.recordSkip(runId, "dispatching");
    if (this.reading.has(runId)) return this.recordSkip(runId, "read in progress");
    const r = this.captureLeaderTerminal(initial);
    // Running workers no longer stop the read: a plan found while they work is held (dispatchHoldFor),
    // so the header can say why and a "concurrent" plan can start alongside them.
    const termAddr = this.leaderTerminalOf(r);
    if (!termAddr) return this.recordSkip(runId, "no leader terminal");

    const since = Date.now();
    this.reading.set(runId, since);
    cx.spawn(async (cx) => {
      let dispatch = null;
      try {
        const res = await withTimeout(cx, hc(["read", "--json", "--lines", "300", termAddr]), `hc read of the Leader (${termAddr})`);
        if (res.code !== 0) {
          warn(`hc read of the Leader of run ${runId} failed:`, (res.stderr ?? res.stdout ?? "").trim());
          this.recordSkip(runId, "Leader read failed");
          return;
        }
        let text = res.stdout ?? "";
        let complete = null;
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed.text === "string") {
            text = parsed.text;
            complete = parsed.complete !== false;
          }
        } catch {}
        const lineCount = text ? text.split(/\r?\n/).length : 0;
        const agentBusy = (typeof agents === "function" ? agents() : []).find((a) => a.address === termAddr)?.status === "working";
        // complete false: hc only gave the visible screen because the Leader is working.
        const leaderBusy = agentBusy || complete === false;
        const outcome = await this.readMarker(r, text, leaderBusy, cx);

        // Read-modify-write without awaiting, so other writers are not clobbered.
        const fresh = getRun(store, runId);
        if (!fresh || !isLivePhase(fresh.phase)) return;
        const next = recordRead(fresh, { at: Date.now(), lines: lineCount, markerStatus: outcome.status });
        next.lastRead = { ...next.lastRead, complete, ...(outcome.status === "dispatched" && outcome.planId ? { markerPlanId: outcome.planId } : {}) };
        // Runs dispatched before markers were remembered learn the marker on first sight (migration).
        if (outcome.rememberMarkers?.length) {
          next.dispatchedMarkers = addDispatchedMarkers(fresh.dispatchedMarkers, outcome.rememberMarkers, outcome.planId);
        }
        // A plan found while workers run is held: remember since when, for the header.
        const hold = outcome.plan ? this.dispatchHoldFor(fresh, outcome.plan) : null;
        let pendingNext = outcome.pendingMarker;
        if (hold) {
          const base = pendingNext !== undefined ? pendingNext : fresh.pendingMarker;
          const heldSince = base?.heldSince ?? fresh.dispatchHold?.since ?? Date.now();
          if (base) pendingNext = { ...base, heldSince };
          next.dispatchHold = { code: hold.code, reason: holdText(hold, heldSince), tasks: hold.tasks ?? [], since: heldSince, at: Date.now() };
        } else if (outcome.plan || pendingNext === null || (pendingNext === undefined && !fresh.pendingMarker)) {
          next.dispatchHold = null;
        }
        if (pendingNext !== undefined) next.pendingMarker = pendingNext;
        // A pendingMarker is never dropped silently: anything but a dispatch, a replacing marker or a
        // reported issue becomes a "dropped" issue.
        let issue = outcome.issue ?? null;
        if (!issue && fresh.pendingMarker && pendingNext === null && outcome.status !== "dispatched" && !outcome.replaced) {
          issue = droppedIssue(fresh.pendingMarker, outcome.dropped ?? "it can no longer be acted on");
        }
        const kept = nextMarkerIssue({ previous: fresh.markerIssue ?? null, outcome: { ...outcome, issue }, markerOnScreen: Boolean(outcome.markerOnScreen), markerKey: outcome.markerKey ?? null });
        // The same issue keeps the time it was first raised.
        next.markerIssue = kept && fresh.markerIssue && kept.key && kept.key === fresh.markerIssue.key && fresh.markerIssue.at ? { ...kept, at: fresh.markerIssue.at } : kept;
        if (issue?.notify) {
          const notified = Array.isArray(next.notifiedMarkerKeys) ? next.notifiedMarkerKeys : [];
          if (!notified.includes(issue.key)) {
            next.notifiedMarkerKeys = [...notified, issue.key].slice(-50);
            notify({
              title: issue.title ?? "Stampede plan marker unreadable",
              body: `${next.repoName}: ${issue.message} ${issue.detail ?? ""}`.trim(),
              level: "error",
            });
          }
        }
        putRun(store, next);
        if (outcome.plan && !hold) {
          const snap = next.pendingMarker?.hash && next.pendingMarker.snapshotRef
            ? { ref: next.pendingMarker.snapshotRef, hash: next.pendingMarker.hash, key: next.pendingMarker.key, count: outcome.screenCount ?? null }
            : null;
          dispatch = { ...outcome, snapshot: snap };
        }
      } catch (e) {
        warn(`reading the Leader of run ${runId} failed:`, String(e?.message ?? e));
      } finally {
        this.releaseGuard(this.reading, runId, since);
      }
      if (dispatch) {
        try {
          await this.dispatchWorkers(runId, dispatch.plan, dispatch.planId, cx, dispatch.markerIds ?? [], dispatch.snapshot);
        } catch (e) {
          warn(`dispatch for run ${runId} failed:`, String(e));
        }
      }
      cx.notify();
    });
  }

  /**
   * The marker on the Leader's screen, or the run's remembered pendingMarker when the screen shows no
   * new one (it scrolled off while the Leader kept working). Returns interpretMarker's outcome plus
   * `pendingMarker`: the value to store (null clears it; undefined leaves it as is).
   */
  async readMarker(r, text, leaderBusy, cx) {
    const pending = r.pendingMarker ?? null;
    const found = extractPlanMarker(text, r.marker);
    const count = countMarkers(text, r.marker);
    const screen = { count, leaderBusy, screenCount: leaderBusy ? null : count };
    let onScreen = null;
    if (found.status !== "none") {
      const memo = pendingMemo(found);
      // A marker whose plan file changed after it was posted waits until it is printed again.
      const held = this.changedMarkerHold(r, memo, screen);
      if (held) return held;
      const outcome = this.withMarkerKey(await this.interpretMarker(r, found, leaderBusy, cx), memo);
      onScreen = { found, outcome, memo };
      const seen = { markerOnScreen: Boolean(memo) && outcome.status !== "none", markerKey: memo?.key ?? null, screenCount: screen.screenCount };
      // A marker Stampede still has to act on: remember it (replacing an older one).
      if (!outcome.settled) {
        const same = memo && pending && pending.key === memo.key;
        const keep = same
          ? { firstSeen: pending.firstSeen, ...(pending.hash ? { hash: pending.hash, snapshotRef: pending.snapshotRef } : {}), ...(pending.heldSince ? { heldSince: pending.heldSince } : {}) }
          : { firstSeen: Date.now() };
        const next = this.pendingAfter(memo ? { ...memo, ...keep } : null, outcome, leaderBusy);
        // No memo: a newer, unidentifiable marker replaced the remembered one.
        return { ...this.snapshotOutcome(outcome, next, screen), ...seen, ...(!memo ? { replaced: true } : {}) };
      }
      if (pending && memo?.key === pending.key) return { ...outcome, ...seen, pendingMarker: null, ...this.dropReason(outcome) };
      if (pending && outcome.status === "dispatched" && memoIdentity(pending) === markerIdentity(found)) {
        return { ...outcome, ...seen, pendingMarker: null };
      }
    }
    const seen = onScreen
      ? { markerOnScreen: Boolean(onScreen.memo) && onScreen.outcome.status !== "none", markerKey: onScreen.memo?.key ?? null, screenCount: screen.screenCount }
      : { markerOnScreen: false, markerKey: null, screenCount: screen.screenCount };
    if (!pending) return { ...(onScreen ? onScreen.outcome : { status: "none" }), ...seen };
    // No new marker on screen: retry the remembered one.
    const retryFound = pending.ref
      ? { status: "file", ref: pending.ref, refs: Array.isArray(pending.refs) ? pending.refs : [pending.ref] }
      : extractPlanMarker(`${r.marker} ${pending.text ?? ""}`, r.marker);
    const outcome = this.withMarkerKey(await this.interpretMarker(r, retryFound, leaderBusy, cx), pending);
    if (outcome.settled) return { ...(onScreen ? onScreen.outcome : { status: "none" }), ...seen, pendingMarker: null, ...this.dropReason(outcome) };
    return { ...this.snapshotOutcome(outcome, this.pendingAfter(pending, outcome, leaderBusy), screen), ...seen };
  }

  /** Why a settled outcome drops a pendingMarker ({} when it was dispatched, which is not a drop). */
  dropReason(outcome) {
    if (outcome.status === "dispatched") return {};
    return { dropped: "the marker is a placeholder or the reserved format example" };
  }

  /** An outcome's issue tagged with its marker (memo key) and the time it was raised. */
  withMarkerKey(outcome, memo) {
    if (!outcome?.issue) return outcome;
    return { ...outcome, issue: { ...outcome.issue, markerKey: memo?.key ?? null, at: Date.now() } };
  }

  /**
   * While the run has a "changed" issue for the marker on screen, that marker is not acted on until
   * it is printed again (more markers on a full screen than when the issue was set). Returns the
   * held outcome, or null to read the marker normally.
   */
  changedMarkerHold(r, memo, screen) {
    const issue = r.markerIssue;
    if (issue?.kind !== "changed" || !memo || memo.key !== issue.markerKey) return null;
    const check = markerReposted({ seenCount: issue.seenCount ?? null, count: screen.count, leaderBusy: screen.leaderBusy });
    if (check.reposted) return null;
    return { status: "changed", markerOnScreen: true, markerKey: memo.key, screenCount: screen.screenCount, issue: { ...issue, seenCount: check.seenCount } };
  }

  /**
   * Applies the plan-file snapshot: the first resolved content hash is stored on the pendingMarker;
   * a later read with another hash is not dispatched, clears the pendingMarker and raises "changed".
   */
  snapshotOutcome(outcome, pendingMarker, screen) {
    if (!pendingMarker || !outcome.planHash) return { ...outcome, pendingMarker };
    const check = planSnapshotCheck({ snapshotHash: pendingMarker.hash, currentHash: outcome.planHash });
    if (check.ok) {
      return { ...outcome, pendingMarker: pendingMarker.hash ? pendingMarker : { ...pendingMarker, hash: outcome.planHash, snapshotRef: outcome.planRef } };
    }
    const { plan: _p, planId: _id, markerIds: _m, ...rest } = outcome;
    return { ...rest, status: "changed", pendingMarker: null, issue: changedIssue(pendingMarker.key, outcome.planRef ?? pendingMarker.snapshotRef, outcome.planHash, screen.screenCount) };
  }

  /** pendingMarker after an outcome: cleared once reported unreadable while the Leader is idle. */
  pendingAfter(memo, outcome, leaderBusy) {
    if (!memo) return null;
    if (!leaderBusy && outcome.status === "unreadable" && outcome.issue) return null;
    return memo;
  }

  /**
   * Turns the Leader's screen into { status, plan?, planId?, issue? }. An issue is shown as a red
   * row; issue.notify asks for one notification per markerKey. While the Leader is still working,
   * an unreadable marker may just be half-printed, so it is not reported yet.
   * `found` is extractPlanMarker's result; a file marker's `refs` (wrapped-path candidates, longest
   * first) are tried in order and the first that resolves and parses wins. `settled: true` means there
   * is nothing left to do for this marker (placeholder, reserved example, already dispatched).
   */
  async interpretMarker(r, found, leaderBusy, cx) {
    // A marker that already launched workers is recognised before any plan file is read.
    const identity = markerIdentity(found);
    const known = findDispatchedMarker(r.dispatchedMarkers, identity);
    if (known) return { status: "dispatched", planId: known.planId ?? null, settled: true };
    let plan = null;
    let source = "inline";
    let planHash = null;
    let planRef = null;
    // Identities this marker is known by once dispatched: the first-line ref and the winning candidate.
    const markerIds = identity ? [identity] : [];
    if (found.status === "file") {
      const refs = [...new Set((Array.isArray(found.refs) && found.refs.length ? found.refs : [found.ref]).map(cleanPlanRef).filter(Boolean))];
      if (!cleanPlanRef(found.ref) || !refs.length) return { status: "none", settled: true };
      let firstError = null;
      for (const ref of refs) {
        const resolved = await this.resolvePlanRef(r, ref, cx);
        if (resolved.ok) {
          plan = resolved.plan;
          source = `@${ref}`;
          planHash = resolved.hash ?? null;
          planRef = ref;
          const candidateId = markerIdentity({ status: "file", ref });
          if (candidateId && !markerIds.includes(candidateId)) markerIds.push(candidateId);
          break;
        }
        firstError ??= `@${ref}: ${resolved.error}`;
      }
      if (!plan) {
        if (leaderBusy) return { status: "file" };
        return {
          status: "unreadable",
          issue: { kind: "unreadable", message: "Plan marker found but unreadable (plan file).", detail: firstError, key: markerKey(refs[0]), notify: true },
        };
      }
    } else if (found.status === "ok") {
      plan = found.plan;
    } else if (found.status === "unreadable") {
      if (leaderBusy) return { status: "unreadable" };
      const snippet = String(found.snippet ?? "").replace(/\s+/g, " ").trim();
      return {
        status: "unreadable",
        issue: { kind: "unreadable", message: "Plan marker found but unreadable (truncated or invalid JSON).", detail: snippet, key: markerKey(found.snippet ?? ""), notify: true },
      };
    } else {
      return { status: found.status, settled: true };
    }

    if (!plan || plan.approvedByUser !== true || !Array.isArray(plan.tasks) || plan.tasks.length === 0) {
      return {
        status: found.status,
        issue: { message: "Plan found but not dispatched: it needs approvedByUser true and a non-empty tasks list.", detail: source, key: null, notify: false },
      };
    }
    const planId = canonicalPlanId(plan);
    if (isReservedExample(plan, planId)) return { status: found.status, settled: true };
    const repoCheck = normalizePlanRepo(plan.repo);
    if (!repoCheck.ok) {
      return {
        status: found.status,
        issue: { title: "Stampede plan not dispatched", message: `Plan found but not dispatched: ${repoCheck.error}`, detail: source, key: markerKey(`${planId}:repo:${repoCheck.error}`), notify: true },
      };
    }
    if (repoCheck.repo) plan = { ...plan, repo: repoCheck.repo };
    else if ("repo" in plan) {
      const { repo: _r, ...rest } = plan;
      plan = rest;
    }
    const baseCheck = normalizePlanBase(plan.base);
    if (!baseCheck.ok) {
      return {
        status: found.status,
        issue: { title: "Stampede plan not dispatched", message: `Plan found but not dispatched: ${baseCheck.error}`, detail: source, key: markerKey(`${planId}:base:${baseCheck.error}`), notify: true },
      };
    }
    if (baseCheck.base) plan = { ...plan, base: baseCheck.base };
    else if ("base" in plan) {
      const { base: _b, ...rest } = plan;
      plan = rest;
    }
    const dispatchedIds = Array.isArray(r.dispatchedPlanIds) ? r.dispatchedPlanIds : [];
    // Dispatched before this marker was remembered: remember it now so later polls skip the read.
    if (dispatchedIds.includes(planId)) return { status: "dispatched", planId, settled: true, rememberMarkers: markerIds };
    const resourceCheck = normalizePlanResources(plan.resources);
    try {
      if (!resourceCheck.ok) throw new Error(resourceCheck.error);
      const tasks = plan.tasks.map((task, index) => normalizeTaskResources(
        { ...task, request: task.request || task.description }, resourceCheck.resources, index,
      ));
      plan = { ...plan, resources: resourceCheck.resources, tasks };
    } catch (error) {
      return {
        status: found.status,
        issue: { title: "Stampede plan not dispatched", message: `Plan found but not dispatched: ${error.message}`, detail: source, key: markerKey(`${planId}:resources:${error.message}`), notify: true },
      };
    }
    return { status: found.status, plan, planId, markerIds, ...(planHash ? { planHash, planRef } : {}) };
  }

  /**
   * The Leader terminal's live folder (panes() cwd, else `hc get --json`), cached per run for
   * LEADER_CWD_CACHE_MS. null when unknown; callers then fall back to the run's repo.
   */
  async leaderCwdOf(r, cx) {
    const terminal = this.leaderTerminalOf(r);
    if (!terminal) return null;
    const cached = this.leaderCwds[r.id];
    if (cached && cached.terminal === terminal && Date.now() - cached.at < LEADER_CWD_CACHE_MS) return cached.cwd;
    let cwd = panes().find((p) => p.terminal === terminal)?.cwd ?? null;
    if (!cwd) {
      try {
        const res = await withTimeout(cx, hc(["get", terminal, "--json"]), `hc get of the Leader (${terminal})`);
        if (res.code === 0) {
          const info = JSON.parse(res.stdout ?? "");
          cwd = typeof info?.cwd === "string" && info.cwd.trim() ? info.cwd.trim() : null;
        }
      } catch (e) {
        warn(`finding the Leader folder of run ${r.id} failed:`, String(e?.message ?? e));
      }
    }
    this.leaderCwds[r.id] = { at: Date.now(), terminal, cwd };
    return cwd;
  }

  /**
   * resolvePlanFile with readFile/realpath built on the run's machine (cached briefly). A relative
   * ref is tried against the Leader's live folder first, then the run's repo (planRefBases).
   */
  async resolvePlanRef(r, ref, cx, { noCache = false } = {}) {
    const on = r.machine ?? null;
    let userHome, leaderCwd;
    try {
      userHome = await this.homeOn(on, cx);
      leaderCwd = await this.leaderCwdOf(r, cx);
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) };
    }
    const bases = planRefBases({ ref, leaderCwd, runRepo: r.repo, userHome });
    if (!bases.length) return { ok: false, error: "No folder to resolve the plan path against" };
    let first = null;
    for (const base of bases) {
      const result = await this.resolvePlanRefIn(r, ref, base, userHome, cx, noCache);
      if (result.ok) return result;
      first ??= result;
    }
    return first;
  }

  /** resolvePlanRef against one `{ repo, onlyHerdr }` base. */
  async resolvePlanRefIn(r, ref, base, userHome, cx, noCache = false) {
    const key = `${r.id}:${base.repo}:${base.onlyHerdr ? "h" : "r"}:${ref}`;
    const cached = this.planFileCache[key];
    if (!noCache && cached && Date.now() - cached.at < PLAN_FILE_CACHE_MS) return cached.result;
    const on = r.machine ?? null;
    const cwd = base.repo;
    let result;
    try {
      const herdrDir = `${userHome.replace(/\/+$/, "")}/.herdr`;
      result = await resolvePlanFile(ref, {
        repo: base.repo,
        onlyHerdr: base.onlyHerdr,
        home: userHome,
        readFile: async (path) => {
          // Only ever read a regular file: a directory (a wrapped path cut at a "/") or a missing path is an error.
          const isFile = await withTimeout(cx, exec("test", ["-f", path], { cwd, on, timeout: IO_TIMEOUT_MS }), `checking ${path}`);
          if (isFile.code !== 0) throw new Error(`Plan path is not a regular file: ${path}`);
          const text = await withTimeout(cx, readTextFile(path, { on }), `reading ${path}`);
          if (text == null) throw new Error(`Plan file not found: ${path}`);
          return text;
        },
        realpath: async (path) => {
          const res = await withTimeout(cx, exec("realpath", [path], { cwd, on, timeout: IO_TIMEOUT_MS }), `realpath ${path}`);
          if (res.code === 0 && res.stdout.trim()) return res.stdout.trim();
          // A missing ~/.herdr only means nothing is allowed there; it must not fail repo files.
          if (path === herdrDir) return herdrDir;
          throw new Error(`Plan file not found: ${path}`);
        },
      });
    } catch (e) {
      result = { ok: false, error: String(e?.message ?? e) };
    }
    this.planFileCache[key] = { at: Date.now(), result };
    return result;
  }

  async homeOn(machine, cx = null) {
    if (!machine) return home();
    if (this.remoteHomes[machine]) return this.remoteHomes[machine];
    const res = await withTimeout(cx, exec("printenv", ["HOME"], { on: machine, timeout: IO_TIMEOUT_MS }), `finding the home folder on ${machine}`);
    const h = res.code === 0 ? res.stdout.trim() : "";
    if (!h) throw new Error(`Could not find the home folder on ${machine}`);
    this.remoteHomes[machine] = h;
    return h;
  }

  /**
   * The lease details workers get for a plan's resources ({ resources, script, root }), or null.
   * Root: $STAMPEDE_LEASE_ROOT on the run's machine, else setup leaseRoot, else ~/.herdr/leases.
   */
  async leaseFor(resources, machine, cx = null) {
    if (!resources || !Object.keys(resources).length) return null;
    const userHome = await this.homeOn(machine ?? null, cx).catch(() => home());
    let envRoot = null;
    try {
      const res = await withTimeout(cx, exec("printenv", ["STAMPEDE_LEASE_ROOT"], { on: machine ?? undefined, timeout: IO_TIMEOUT_MS }), "reading STAMPEDE_LEASE_ROOT");
      envRoot = res.code === 0 ? res.stdout.trim() : null;
    } catch (e) {
      warn("reading STAMPEDE_LEASE_ROOT failed:", String(e));
    }
    const setupRoot = typeof (shared(SETUP_KEY) ?? {}).leaseRoot === "string" ? shared(SETUP_KEY).leaseRoot : this.leaseRoot;
    return { resources, script: leaseScriptPath(userHome), root: resolveLeaseRoot({ envRoot, setupRoot, userHome }) };
  }

  /** The stored lease for a task's prompt, including its assignment on a relaunch or failover. */
  leaseOfRun(r, task = null) {
    const resources = task?.resources ?? r?.resources;
    const script = task?.leaseScript ?? r?.leaseScript;
    const root = task?.leaseRoot ?? r?.leaseRoot;
    return resources && script && root ? { resources, script, root } : null;
  }

  async checkDispatchDisk(runId, planId, repo, machine, cx) {
    const previous = getRun(store, runId)?.diskNotice;
    if (previous?.hold && previous.planId === planId && previous.repo === repo && Date.now() - previous.at < SKIP_RECORD_MS) return true;

    const on = machine ?? undefined;
    const options = { on, timeout: IO_TIMEOUT_MS };
    const configured = await withTimeout(cx, exec("cat", [`${repo}/.stampede/disk-paths.local`], options), "reading disk paths").catch(() => null);
    const checks = await Promise.all(diskPaths(repo, configured?.code === 0 ? configured.stdout : "").map(async (path) => {
      const result = await withTimeout(cx, exec("df", ["-Pk", path], options), "checking free disk space").catch(() => null);
      return diskCheck(path, result);
    }));
    const issues = checks.filter(Boolean);
    const hold = issues.some((item) => item.hold);
    const latest = getRun(store, runId);
    if (!latest || !isLivePhase(latest.phase)) return true;
    if (issues.length || latest.diskNotice) {
      putRun(store, { ...latest, diskNotice: issues.length ? { hold, planId, repo, at: Date.now(), lines: issues.map((item) => item.message) } : null });
      cx.notify();
    }
    return hold;
  }

  async prepareWorktreeRoot(repo, on) {
    const result = await exec("sh", ["-c", PREPARE_WORKTREE_ROOT, "stampede-worktree-root", repo], { on: on ?? undefined, timeout: IO_TIMEOUT_MS });
    const root = result.stdout?.replace(/\r?\n$/, "") ?? "";
    if (result.code !== 0 || !root.startsWith("/")) {
      throw new Error(firstLine(result.stderr) || `could not prepare a worktree directory on the same volume as ${repo}`);
    }
    return root;
  }

  async worktreeTargetIssue(repo, path, on) {
    const result = await exec("sh", ["-c", CHECK_WORKTREE_TARGET, "stampede-worktree-target", repo, path], { on: on ?? undefined, timeout: IO_TIMEOUT_MS });
    return result.code === 0 ? null : firstLine(result.stderr) || `could not verify the worktree volume for ${path}`;
  }

  async dispatchWorkers(runId, plan, planId, cx, markerIds = [], snapshot = null) {
    if (this.dispatching.has(runId)) return;
    const current = getRun(store, runId);
    if (!current || !isLivePhase(current.phase)) return;
    // Never dispatch the Leader prompt's format example.
    if (isReservedExample(plan, planId)) return;

    const dispatchedIds = Array.isArray(current.dispatchedPlanIds) ? current.dispatchedPlanIds : [];
    if (dispatchedIds.includes(planId)) return;
    if (current.dispatched && canonicalPlanId(current) === planId) return;

    // Double check: running workers hold the plan unless it may run concurrently.
    const hold = this.dispatchHoldFor(current, plan);
    if (hold) return this.recordSkip(runId, holdText(hold, current.pendingMarker?.heldSince ?? current.dispatchHold?.since));

    const since = Date.now();
    this.dispatching.set(runId, since);
    try {
      // The plan file must still be the one seen when the marker was first resolved (re-read, no cache).
      if (snapshot?.ref && snapshot.hash) {
        const again = await this.resolvePlanRef(current, snapshot.ref, cx, { noCache: true });
        const check = planSnapshotCheck({ snapshotHash: snapshot.hash, currentHash: again.ok ? again.hash : "unreadable" });
        if (!check.ok) {
          this.markPlanChanged(runId, snapshot, again.ok ? again.hash : null);
          cx.notify();
          return;
        }
      }
      let place;
      try {
        place = await this.resolveDispatchRepo(current, plan, planId, cx);
      } catch (e) {
        place = { ok: false, reason: `could not check the worker repository: ${String(e?.message ?? e)}` };
        this.refuseDispatch(runId, planId, place.reason);
      }
      if (!place.ok) {
        cx.notify();
        return;
      }
      if (await this.checkDispatchDisk(runId, planId, place.repo ?? current.repo, current.machine, cx)) return;
      // Optional plan "base": worktrees branch from it, so it must be a local branch.
      if (plan.base) {
        const verified = await gitExec(place.repo ?? current.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${plan.base}`], current.machine);
        if (!verified.ok) {
          this.refuseDispatch(runId, planId, `base branch "${plan.base}" is not a local branch`, `Create the branch, or re-emit the plan with "base" set to an existing local branch.`);
          cx.notify();
          return;
        }
      }
      let worktreeRoot = null;
      if (resolveIsolation(current, plan) === "worktrees") {
        try {
          worktreeRoot = await this.prepareWorktreeRoot(place.repo ?? current.repo, current.machine);
        } catch (e) {
          this.refuseDispatch(runId, planId, String(e?.message ?? e), "Make the worktree directory beside the repository writable on the same volume, then re-emit the plan.");
          cx.notify();
          return;
        }
      }
      // Keep the resource declarations and lease location for tasks that start later.
      const lease = await this.leaseFor(plan.resources, current.machine, cx);
      let baseBranch = plan.base;
      if (!baseBranch) {
        const baseRes = await gitExec(place.repo ?? current.repo, ["rev-parse", "--abbrev-ref", "HEAD"], current.machine);
        baseBranch = baseRes.ok && baseRes.out ? baseRes.out : "HEAD";
      }
      // Re-read after the git checks; the record may have moved on.
      const latestBefore = getRun(store, runId);
      if (!latestBefore || !isLivePhase(latestBefore.phase)) return;
      // The resolved repo is this round's repo; a plan "repo" also becomes the run's repo for later rounds.
      const latestIds = Array.isArray(latestBefore.dispatchedPlanIds) ? latestBefore.dispatchedPlanIds : [];
      if (latestIds.includes(planId)) return;
      const current2 = place.source === "plan" ? { ...latestBefore, repo: place.repo, repoName: place.repoName } : latestBefore;
      const lateHold = this.dispatchHoldFor(current2, plan);
      if (lateHold) return this.recordSkip(runId, holdText(lateHold, current2.pendingMarker?.heldSince ?? current2.dispatchHold?.since));
      return await this.dispatchResolved(runId, current2, plan, planId, latestIds, cx, markerIds, lease, worktreeRoot, baseBranch);
    } finally {
      this.releaseGuard(this.dispatching, runId, since);
    }
  }

  /**
   * Checks where this round's workers may launch (run.repo and plan.repo, on the run's machine).
   * Refusal: records the reason as the run's marker issue, notifies once per (run, planId, reason),
   * and leaves the plan undispatched so the Leader can re-emit it with "repo".
   */
  async resolveDispatchRepo(r, plan, planId, cx) {
    const on = r.machine ?? null;
    const userHome = await this.homeOn(on);
    const runDetected = r.repo ? await detectRepo(r.repo, on).catch(() => null) : null;
    const planDetected = plan.repo ? await detectRepo(plan.repo, on).catch(() => null) : null;
    const res = resolveWorkerRepo({
      runRepo: r.repo,
      runRepoIsGit: Boolean(runDetected),
      planRepo: plan.repo,
      planRepoDetected: planDetected,
      userHome,
    });
    if (!res.ok) this.refuseDispatch(r.id, planId, res.reason);
    return res;
  }

  /** The plan file changed after its marker was posted: no dispatch, pendingMarker cleared, "changed" issue. */
  markPlanChanged(runId, snapshot, newHash) {
    const fresh = getRun(store, runId);
    if (!fresh) return;
    const issue = changedIssue(snapshot.key, snapshot.ref, newHash, snapshot.count);
    const notified = Array.isArray(fresh.notifiedMarkerKeys) ? fresh.notifiedMarkerKeys : [];
    const first = !notified.includes(issue.key);
    putRun(store, {
      ...fresh,
      pendingMarker: null,
      dispatchHold: null,
      markerIssue: issue,
      ...(first ? { notifiedMarkerKeys: [...notified, issue.key].slice(-50) } : {}),
    });
    warn(`run ${runId}: plan file @${snapshot.ref} changed after its marker was posted; not dispatched.`);
    if (first) notify({ title: issue.title, body: `${fresh.repoName}: ${issue.message} ${issue.detail ?? ""}`.trim(), level: "error" });
  }

  refuseDispatch(runId, planId, reason, detail = "Re-emit the plan with \"repo\" set to the absolute path of the git repository.") {
    const key = markerKey(`repo:${planId}:${reason}`);
    const fresh = getRun(store, runId);
    if (!fresh) return;
    const notified = Array.isArray(fresh.notifiedMarkerKeys) ? fresh.notifiedMarkerKeys : [];
    const first = !notified.includes(key);
    putRun(store, {
      ...fresh,
      markerIssue: {
        kind: "repo",
        planId,
        message: `Workers not started: ${reason}.`,
        detail,
        key,
        notify: true,
      },
      ...(first ? { notifiedMarkerKeys: [...notified, key].slice(-50) } : {}),
    });
    warn(`run ${runId} plan ${planId}: not dispatched: ${reason}`);
    if (first) {
      notify({
        title: "Stampede workers not started",
        body: `${fresh.repoName}: ${reason}.`,
        level: "error",
      });
    }
  }

  /** Dispatch body; `this.dispatching` already holds runId and dispatchWorkers releases it. */
  async dispatchResolved(runId, current, plan, planId, dispatchedIds, cx, markerIds, lease, worktreeRoot, baseBranch) {
    // Isolation comes from the plan field or the run, never from the request wording.
    const isolation = resolveIsolation(current, plan);
    const wantsSameCheckout = isolation === "tabs";
    // Worktree workers open as tabs in the run's space unless the plan says "spaces"; stored per task.
    const placementCheck = normalizeWorkerPlacement(plan.workerPlacement);
    const placement = placementCheck.ok ? placementCheck.placement : "tabs";
    const legacy = legacyIsolationGuess(plan);
    if (legacy !== isolation) {
      warn(`run ${runId} plan ${planId}: isolation is "${isolation}" (plan field or run setting); the old wording guess would have chosen "${legacy}". Not acting on the guess.`);
    }
    const overlaps = findScopeOverlaps(plan.tasks);

    const round = (current.round || 0) + 1;
    // Active and queued workers keep their dashboard rows when a concurrent round starts.
    const carried = (current.tasks ?? []).filter((t) => this.isTaskRunning(current, t));
    const carriedIds = new Set(carried.map((t) => t.id));
    const previousTasks = (current.tasks ?? []).filter((t) => !carriedIds.has(t.id));
    const allHistoricalIds = new Set([
      ...(current.history ?? []).flatMap((h) => (h.tasks ?? []).map((t) => t.id)),
      ...(current.tasks ?? []).map((t) => t.id),
    ]);
    // Run defaults from the setup view; a task-level model always wins.
    const defaultModels = sanitizeDefaultModels((shared(SETUP_KEY) ?? {}).defaultModels);
    // New tasks never go to a harness the run's limit book marks exhausted (when a fallback exists).
    const book = createLimitBook(current.limits);
    const now = Date.now();
    const rerouted = [];
    const sharedResources = lease ? scalarResources(lease.resources) : null;

    const updated = {
      ...current,
      resources: lease ? lease.resources : null,
      ...(lease ? { leaseScript: lease.script, leaseRoot: lease.root } : {}),
      dispatched: true,
      dispatchedPlanIds: [...dispatchedIds, planId],
      dispatchedMarkers: addDispatchedMarkers(current.dispatchedMarkers, markerIds, planId),
      lastPlanSignature: planId,
      round,
      phase: "running",
      sameCheckout: wantsSameCheckout,
      resolvedIsolation: isolation,
      scopeOverlaps: overlaps,
      markerIssue: null,
      pendingMarker: null,
      title: plan.title || (round > 1 ? `Stampede Plan (Round ${round})` : "Stampede Plan"),
      history: [
        ...(current.history ?? []),
        ...(previousTasks.length ? [{ round: current.round || 1, title: current.title, tasks: previousTasks }] : []),
      ],
      dispatchHold: null,
      tasks: [...carried.map((t) => ({ ...t, sameCheckout: this.taskSameCheckout(current, t), carriedFrom: t.carriedFrom ?? (current.round || 1) })), ...plan.tasks.map((t, idx) => {
        const rawId = (t.id || `task-${idx + 1}`).replace(/[^A-Za-z0-9._-]+/g, "-");
        let id = rawId;
        let suffix = 2;
        while (allHistoricalIds.has(id)) {
          id = `${rawId}-r${suffix}`;
          suffix++;
        }
        allHistoricalIds.add(id);

        const planned = t.preferred_harness || t.harness || current.workers[idx % current.workers.length] || current.leader;
        const fields = planTaskModelFields(t, planned, idx);
        let harness = planned;
        let model = fields.model;
        let effort = fields.effort;
        let switchedFrom = null;
        if (book.isExhausted(planned, now)) {
          const target = pickFallback(planned, fields.fallback, current.workers, book, now);
          if (target) {
            rerouted.push(`${id}: ${planned} → ${target}`);
            switchedFrom = [planned];
            harness = target;
            // The plan's model and effort belong to the planned harness.
            model = undefined;
            effort = undefined;
          }
        }
        // A rerouted task runs the fallback harness with no model, like a live failover.
        const runDefault = switchedFrom ? undefined : defaultModels[normalizeHarnessKind(harness)];
        return {
          id,
          title: t.title || id,
          request: t.request || t.description || "",
          write_scope: Array.isArray(t.write_scope) ? t.write_scope : ["**"],
          preferred_harness: harness,
          ...(model ? { model } : runDefault ? { model: runDefault, modelSource: "default" } : {}),
          ...(effort ? { effort } : {}),
          fallback: fields.fallback,
          ...(typeof t.ticket === "string" && t.ticket.trim() ? { ticket: t.ticket.trim() } : {}),
          ...(switchedFrom ? { switchedFrom } : {}),
          tabName: `${id} (${harness})`,
          branch: `stampede/${id}`,
          baseBranch,
          sameCheckout: wantsSameCheckout,
          workerPlacement: placement,
          ...(t.needs?.length ? {
            needs: t.needs,
            resourceQueue: { resources: plan.resources },
            launchRepo: current.repo,
            worktreeRoot,
            leaseScript: lease?.script,
            leaseRoot: lease?.root,
          } : sharedResources ? { resources: sharedResources } : {}),
        };
      })],
    };
    putRun(store, updated);
    if (overlaps.length) {
      warn(`run ${runId} plan ${planId}: ${overlaps.length} write_scope overlap(s); dispatching anyway.`);
    }
    cx.notify();

    try {
      const launchFailures = [];
      let launched = 0;
      for (const planned of updated.tasks.filter((task) => !carriedIds.has(task.id))) {
        const task = planned.resourceQueue ? this.reserveQueuedWorker(runId, planned.id) : planned;
        if (!task) continue;
        const error = await this.launchDispatchedWorker(updated, task, worktreeRoot, cx);
        if (error) launchFailures.push(`${task.id}: ${error}`);
        else launched++;
      }
      notify({
        title: round > 1 ? `Stampede Dispatched (Round ${round}: ${launched} workers)` : `Stampede Dispatched (${launched} workers)`,
        body: wantsSameCheckout
          ? `Launched ${launched} parallel worker tabs in ${updated.repoName}.`
          : placement === "spaces"
            ? `Launched ${launched} isolated worktree spaces in parallel in ${updated.repoName}.`
            : `Launched ${launched} isolated worktree tabs in parallel in ${updated.repoName}.`,
        level: "success",
      });
      if (launchFailures.length) {
        notify({
          title: `Stampede blocked ${launchFailures.length} task${launchFailures.length === 1 ? "" : "s"}`,
          body: `No worker was opened for: ${launchFailures.join("; ")}`,
          level: "error",
        });
      }
      if (rerouted.length) {
        notify({
          title: "Stampede rerouted tasks away from exhausted harnesses",
          body: `Usage limit still active, so: ${rerouted.join("; ")}.`,
          level: "info",
        });
      }
    } finally {
      cx.notify();
    }
  }

  holdsTaskResources(r, task) {
    if (task.resourceStarting) return true;
    if (task.resourceQueue || task.launchError || task.finished || !task.needs?.length) return false;
    const live = this.findWorkerLiveStatus(r, task);
    if (live.status === "working" || live.status === "blocked") return true;
    if (live.status === "done") return false;
    const completion = classifyWorker(task, { facts: this.freshCoreFacts(), graceMs: LAUNCH_GRACE_MS });
    return !workerRoundOutcome([completion]);
  }

  /** Explicit needs are exclusive across runs on the same machine. */
  heldResourceLocks(r, taskId) {
    const held = new Set();
    for (const other of listRuns(store)) {
      if ((other.machine ?? null) !== (r.machine ?? null)) continue;
      for (const task of other.tasks ?? []) {
        if (other.id === r.id && task.id === taskId) continue;
        const locks = taskResourceLockNames(task);
        if (locks.length && this.holdsTaskResources(other, task)) {
          for (const lock of locks) held.add(lock);
        }
      }
    }
    return held;
  }

  /** Persist the full reservation before any worker launch awaits I/O. */
  reserveQueuedWorker(runId, taskId) {
    const r = getRun(store, runId);
    const task = r?.tasks?.find((row) => row.id === taskId);
    if (!task?.resourceQueue || r.phase !== "running") return null;
    const assignment = assignTaskResources(task.needs, task.resourceQueue.resources, this.heldResourceLocks(r, taskId));
    if (assignment.waitingFor) {
      if (task.resourceQueue.waitingFor !== assignment.waitingFor) {
        this.updateTask(runId, taskId, (row) => ({ ...row, resourceQueue: { ...row.resourceQueue, waitingFor: assignment.waitingFor } }));
      }
      return null;
    }
    const resources = assignment.resources;
    const claimed = {
      ...task,
      title: substituteResources(task.title, resources),
      request: substituteResources(task.request, resources),
      resources,
      resourceQueue: null,
      resourceStarting: true,
    };
    this.updateTask(runId, taskId, () => claimed);
    return claimed;
  }

  resumeResourceQueue(r, cx) {
    if (r.phase !== "running" || !r.tasks?.some((task) => task.needs?.length)) return;
    this.refreshCoreFacts(cx);
    if (this.dispatching.has(r.id) || r.tasks.some((task) => task.resourceStarting)) return;
    for (const waiting of r.tasks) {
      if (!waiting.resourceQueue) continue;
      const task = this.reserveQueuedWorker(r.id, waiting.id);
      if (!task) continue;
      cx.spawn(async (cx) => {
        const error = await this.launchDispatchedWorker(r, task, task.worktreeRoot, cx);
        if (error) notify({ title: "Stampede worker not started", body: `${task.id}: ${error}`, level: "error" });
      });
      return;
    }
  }

  /** Open a newly dispatched worker, either immediately or after it acquires its resources. */
  async launchDispatchedWorker(r, task, worktreeRoot, cx) {
    const repo = task.launchRepo ?? r.repo;
    const sameCheckout = task.sameCheckout;
    const result = {};
    try {
      const workerPrompt = buildWorkerPrompt(task, task.baseBranch, sameCheckout, this.leaseOfRun(r, task));
      const argv = argvForTask(this.agentFor(task.preferred_harness), task);
      let folder = repo;
      if (!sameCheckout) {
        const slug = task.branch.replace(/[^A-Za-z0-9._-]+/g, "-");
        folder = `${worktreeRoot}/${slug}`;
        const volumeIssue = await this.worktreeTargetIssue(repo, folder, r.machine);
        result.worktree = folder;
        if (volumeIssue) throw new Error(`git worktree add failed: ${volumeIssue}`);
        result.worktreeRoot = worktreeRoot;
        const exists = (await gitExec(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${task.branch}`], r.machine)).ok;
        const args = exists
          ? ["worktree", "add", folder, task.branch]
          : ["worktree", "add", "-b", task.branch, folder, task.baseBranch];
        const added = await gitExec(repo, args, r.machine);
        if (added.ok) {
          await this.linkNodeModules(repo, folder, r.machine);
        } else {
          const head = await gitExec(folder, ["rev-parse", "--abbrev-ref", "HEAD"], r.machine).catch(() => ({ ok: false }));
          const detected = await detectRepo(folder, r.machine).catch(() => null);
          if (!(head.ok && head.out === task.branch && detected?.top === folder && detected.main === repo)) {
            throw new Error(`git worktree add failed: ${firstLine(added.err) || "unknown error"}`);
          }
        }
      }

      if (!isLivePhase(getRun(store, r.id)?.phase)) return null;
      const runSpaceAlive = r.spaceId != null && spaces().some((s) => s.id === r.spaceId);
      const target = workerLaunchTarget({
        isolation: sameCheckout ? "tabs" : "worktrees",
        placement: task.workerPlacement,
        runSpace: r.spaceId,
        runSpaceAlive,
      });
      if (!sameCheckout && task.workerPlacement === "tabs" && target.kind === "space") {
        warn(`run ${r.id} task ${task.id}: the run's space ${r.spaceId ?? "(none)"} is gone; opening the worker in a new space instead of a tab.`);
      }
      const res = target.kind === "tab"
        ? run("tab.new", { name: task.tabName, space: target.space, folder, argv, task: workerPrompt })
        : run("space.new", { folder, machine: r.machine, tab: task.tabName, argv, task: workerPrompt });
      result.tabId = res?.tab ?? null;
      result.terminal = res?.terminal ?? null;
      result.spaceId = res?.space ?? (target.kind === "tab" ? target.space : null) ?? null;
      result.launchedAt = Date.now();
    } catch (error) {
      result.launchError = String(error?.message ?? error);
      result.tabId = result.terminal = result.spaceId = null;
    } finally {
      this.updateTask(r.id, task.id, (row) => ({ ...row, ...result, ...(task.resourceStarting ? { resourceStarting: false } : {}) }));
      cx.notify();
    }
    if (result.launchedAt != null && !(result.terminal && result.tabId && result.spaceId)) {
      this.resolveLaunchedWorker(r.id, task.id, cx);
    }
    return result.launchError ?? null;
  }

  async integrateBranches(runId, cx) {
    const activeRun = getRun(store, runId);
    if (!activeRun || !activeRun.tasks?.length || activeRun.tasks.some((task) => task.resourceQueue || task.resourceStarting) || this.busy) return;
    this.busy = true;
    this.statusMsg = "Integrating verified worker branches onto stampede/integration…";
    cx.notify();

    try {
      const repo = activeRun.repo;
      const on = activeRun.machine;
      const root = await this.prepareWorktreeRoot(repo, on);
      const intPath = `${root}/stampede-integration`;
      const intBranch = "stampede/integration";
      const volumeIssue = await this.worktreeTargetIssue(repo, intPath, on);
      if (volumeIssue) throw new Error(volumeIssue);
      const detected = await detectRepo(intPath, on).catch(() => null);
      if (detected?.top === intPath && detected.main === repo) {
        const head = await gitExec(intPath, ["rev-parse", "--abbrev-ref", "HEAD"], on);
        if (!head.ok || head.out !== intBranch) throw new Error(`${intPath} is not on ${intBranch}`);
      } else {
        const exists = (await gitExec(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${intBranch}`], on)).ok;
        const addArgs = exists
          ? ["worktree", "add", intPath, intBranch]
          : ["worktree", "add", "-b", intBranch, intPath, "HEAD"];
        const added = await gitExec(repo, addArgs, on);
        if (!added.ok) throw new Error(firstLine(added.err) || `could not create ${intPath}`);
      }

      let mergedCount = 0;
      for (const task of activeRun.tasks) {
        const merge = await gitExec(intPath, ["merge", "--no-ff", "-m", `feat(stampede): integrate ${task.id}`, task.branch], on);
        if (merge.ok) mergedCount++;
      }

      this.statusMsg = `✓ Integrated ${mergedCount}/${activeRun.tasks.length} worker branch(es) onto ${intBranch}.`;
      const latest = getRun(store, runId) ?? activeRun;
      putRun(store, { ...latest, phase: "integrated" });
      notify({
        title: "Stampede Integration Complete",
        body: this.statusMsg,
        level: "success",
      });
    } catch (e) {
      this.error = `Integration failed: ${String(e)}`;
    }
    this.busy = false;
    cx.notify();
  }

  /** Symlink repo/node_modules into a fresh worktree and keep it out of git. Never throws. */
  async linkNodeModules(repo, wtPath, on) {
    try {
      const src = `${repo}/node_modules`;
      const dst = `${wtPath}/node_modules`;
      const hasSrc = (await exec("test", ["-d", src], { cwd: repo, on })).code === 0;
      if (!hasSrc) return;
      // -e misses dangling symlinks, so also check -L.
      const hasDst = (await exec("sh", ["-c", 'test -e "$1" || test -L "$1"', "sh", dst], { cwd: wtPath, on })).code === 0;
      if (!hasDst) {
        const ln = await exec("ln", ["-s", src, dst], { cwd: wtPath, on });
        if (ln.code !== 0) {
          warn(`could not link node_modules into ${wtPath}:`, (ln.stderr ?? ln.stdout ?? "").trim());
          return;
        }
      }
      const common = await gitExec(wtPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
      if (!common.ok || !common.out) {
        warn(`could not find git common dir for ${wtPath}:`, common.err);
        return;
      }
      const ex = await exec("sh", ["-c", ENSURE_EXCLUDE_SH, "sh", `${common.out}/info/exclude`], { cwd: wtPath, on });
      if (ex.code !== 0) warn("could not update info/exclude:", (ex.stderr ?? ex.stdout ?? "").trim());
    } catch (e) {
      warn(`node_modules link failed for ${wtPath}:`, String(e));
    }
  }

  /**
   * Dashboard only: for each blocked worker, read its screen (throttled per task), cache any
   * trust dialog for the card, notify once per blocked episode, and auto-trust when allowed.
   */
  watchBlockedWorkers(activeRun, cx) {
    if (props()?.mode !== "dashboard") return;
    const now = Date.now();
    const seen = new Set();
    for (const task of activeRun?.tasks ?? []) {
      const key = `${activeRun.id}:${task.id}`;
      seen.add(key);
      const live = this.findWorkerLiveStatus(activeRun, task);
      if (live?.status !== "blocked") {
        delete this.blockState[key];
        delete this.trustCache[key];
        continue;
      }
      let bs = this.blockState[key];
      if (!bs) bs = this.blockState[key] = { notified: false };
      if (!live.terminal) {
        if (!bs.notified) {
          bs.notified = true;
          this.notifyBlocked(task, false);
        }
        continue;
      }
      const cache = this.trustCache[key];
      if (cache && (cache.pending || now - cache.at < TRUST_READ_INTERVAL_MS)) continue;
      this.trustCache[key] = { ...(cache ?? {}), pending: true, at: now };
      const terminal = live.terminal;
      cx.spawn(async (cx) => {
        let dialog = null;
        try {
          const res = await hc(["read", "--lines", "40", terminal]);
          if (res.code === 0) dialog = parseTrustDialog(res.stdout ?? "") ?? null;
        } catch {}
        // The task left the blocked state (or a new episode began) while we were reading.
        if (this.blockState[key] !== bs) return;
        this.trustCache[key] = {
          at: Date.now(),
          pending: false,
          terminal,
          dialog,
          folder: trustDialogFolder(dialog),
          excerpt: trustDialogExcerpt(dialog, 6),
        };
        const latest = getRun(store, activeRun.id);
        const accepted = this.autoTrustCounts[key] ?? 0;
        const auto = shouldAutoTrust({
          enabled: (shared(SETUP_KEY) ?? {}).autoTrustWorktrees === true,
          dialog,
          task,
          sameCheckout: this.taskSameCheckout(latest ?? activeRun, task),
          userHome: home(),
          repoName: activeRun.repoName,
          acceptedCount: accepted,
        });
        if (auto) {
          this.autoTrustCounts[key] = accepted + 1;
          bs.notified = true; // the auto-trust notification replaces "needs you"
          try {
            await hc(["keys", terminal, ...dialog.acceptKeys]);
          } catch (e) {
            warn(`auto-trust keys failed for ${task.id}:`, String(e));
          }
          // Give the harness time to leave the dialog before reading again.
          this.trustCache[key] = { at: Date.now() + TRUST_READ_INTERVAL_MS, pending: false, terminal, dialog: null };
          notify({
            title: "Stampede auto-trusted a worktree",
            body: `Accepted folder trust for ${task.id} (${task.preferred_harness}) in ${task.worktree} (${accepted + 1}/${MAX_AUTO_TRUSTS_PER_TASK}).`,
            level: "info",
          });
        } else if (!bs.notified) {
          bs.notified = true;
          this.notifyBlocked(task, Boolean(dialog));
        }
        cx.notify();
      });
    }
    for (const k of Object.keys(this.trustCache)) if (!seen.has(k)) delete this.trustCache[k];
    for (const k of Object.keys(this.blockState)) if (!seen.has(k)) delete this.blockState[k];
  }

  /**
   * Dashboard only: reads idle/blocked/done(-without-commit) workers' screens (at most once per
   * LIMIT_READ_INTERVAL_MS per worker, never two reads of one worker at once) and the idle Leader's,
   * and records usage limits in the run's limit book.
   */
  watchUsageLimits(activeRun, cx) {
    if (props()?.mode !== "dashboard") return;
    if (!activeRun || !isLivePhase(activeRun.phase)) return;
    const now = Date.now();
    const seen = new Set();
    for (const task of activeRun.tasks ?? []) {
      const key = `${activeRun.id}:${task.id}`;
      seen.add(key);
      if (task.finished || task.merged || this.switching.has(key)) continue;
      const live = this.findWorkerLiveStatus(activeRun, task);
      const st = live?.status;
      if (st === "working" && task.gitAccess) {
        // The agent is working again: drop the banner; a new failure is detected on its next stop.
        this.updateTask(activeRun.id, task.id, (x) => ({ ...x, gitAccess: null }));
      }
      if (st === "working" && task.limitHit) {
        // The agent is working again: the limit episode is over.
        this.updateTask(activeRun.id, task.id, (x) => ({ ...x, limitHit: null }));
        continue;
      }
      if ((st !== "idle" && st !== "blocked" && st !== "done") || !live.terminal) continue;
      const cache = this.limitCache[key];
      if (cache && (cache.pending || now - cache.at < LIMIT_READ_INTERVAL_MS)) continue;
      this.limitCache[key] = { pending: true, at: now };
      const terminal = live.terminal;
      const harness = task.preferred_harness;
      cx.spawn(async (cx) => {
        let info = null;
        let gitInfo = null;
        try {
          const committed = st === "done" && (await this.taskHasCommits(activeRun, task));
          if (!committed) {
            const res = await hc(["read", "--lines", "40", terminal]);
            if (res.code === 0) {
              info = detectUsageLimit(harness, res.stdout ?? "", Date.now());
              gitInfo = detectGitAccessDenied(res.stdout ?? "");
            }
          }
        } catch (e) {
          warn(`usage-limit read failed for ${task.id}:`, String(e));
        } finally {
          this.limitCache[key] = { pending: false, at: Date.now() };
        }
        if (gitInfo) this.recordWorkerGitAccess(activeRun.id, task.id, terminal, gitInfo);
        if (info) this.recordWorkerLimit(activeRun.id, task.id, harness, info, cx);
        cx.notify();
      });
    }
    this.watchLeaderLimit(activeRun, now, cx);
    seen.add(`${activeRun.id}:leader`);
    for (const k of Object.keys(this.limitCache)) if (!seen.has(k)) delete this.limitCache[k];
  }

  /** Core terminal facts (hc ls --all --json) no older than FACTS_FRESH_MS, else null. */
  freshCoreFacts() {
    const f = this.coreFacts;
    return f && Date.now() - f.at < FACTS_FRESH_MS ? f.map : null;
  }

  /** Re-reads the core's terminal list (live and finished) at most once per FACTS_INTERVAL_MS. */
  refreshCoreFacts(cx) {
    if (this.coreFactsPending) return;
    if (this.coreFacts && Date.now() - this.coreFacts.at < FACTS_INTERVAL_MS) return;
    this.coreFactsPending = true;
    cx.spawn(async (cx) => {
      try {
        const res = await withTimeout(cx, hc(["ls", "--all", "--json"]), "hc ls");
        const map = res?.code === 0 ? parseTerminalFacts(res.stdout ?? "") : null;
        if (map) this.coreFacts = { at: Date.now(), map };
        else warn("hc ls --all --json gave no terminal list:", String(res?.stderr ?? res?.stdout ?? "").trim().slice(0, 200));
      } catch (e) {
        warn("hc ls for worker completion failed:", String(e?.message ?? e));
      } finally {
        this.coreFactsPending = false;
      }
    });
  }

  /**
   * The run's workers not yet reported for their current attempt, with completion statuses.
   * A carried worker is one row of run.tasks, so it is reported once, with whichever round it settles in.
   */
  completionEntries(r, facts) {
    const reported = r.completionReported ?? {};
    const now = Date.now();
    const out = [];
    for (const task of r.tasks ?? []) {
      if (!task?.id || task.merged) continue;
      const attempt = attemptKey(task);
      if (reported[task.id] === attempt) continue;
      const c = classifyWorker(task, {
        facts,
        pending: !task.terminal && !task.launchError && this.launchPending(r, task),
        switching: this.switching.has(`${r.id}:${task.id}`),
        now,
        graceMs: LAUNCH_GRACE_MS,
      });
      out.push({ id: task.id, status: c.status, settledTurn: c.settledTurn, attempt, reason: c.reason ?? null });
    }
    return out;
  }

  /** Why a notice no longer describes the live run and round, or null while it still does. */
  completionNoticeStale(r, notice) {
    if (!r || r.phase !== "running") return "the run is no longer running";
    if ((r.round || 0) !== notice.round) return `round ${r.round || 0} replaced round ${notice.round}`;
    for (const w of notice.workers ?? []) {
      const task = (r.tasks ?? []).find((x) => x.id === w.id);
      if (!task) return `worker ${w.id} left the run`;
      if (task.merged) return `worker ${w.id} was merged`;
      if (attemptKey(task) !== w.attempt) return `worker ${w.id} was relaunched or switched`;
    }
    return null;
  }

  /** Read-modify-write of the run's notice, applied only while it is still notice `key`. */
  patchNotice(runId, key, fn) {
    return this.patchRun(runId, (fresh) => {
      const cur = fresh.completionNotice;
      if (!cur || cur.key !== key) return null;
      const next = fn(cur, fresh);
      return next ? { ...fresh, ...next } : null;
    });
  }

  /** The completionReported map with the notice's worker attempts added (pruned to current tasks). */
  reportedWith(fresh, notice) {
    const ids = new Set((fresh.tasks ?? []).map((t) => t.id));
    const out = {};
    for (const [id, attempt] of Object.entries(fresh.completionReported ?? {})) if (ids.has(id)) out[id] = attempt;
    for (const w of notice.workers ?? []) out[w.id] = w.attempt;
    return out;
  }

  /** Records why a pending notice is not being sent (written only when the reason changes). */
  setNoticeWaiting(runId, notice, waiting) {
    let alert = false;
    this.patchNotice(runId, notice.key, (n) => {
      if (n.state !== "pending") return null;
      alert = waiting.leaderDone === true && !n.alertedLeaderDone;
      if (!alert && n.waiting?.reason === waiting.reason && n.waiting?.reachable === waiting.reachable) return null;
      return { completionNotice: {
        ...n,
        waiting: { ...waiting, since: Date.now() },
        alertedLeaderDone: n.alertedLeaderDone || alert,
      } };
    });
    if (alert) {
      notify({
        title: "Stampede workers settled",
        body: `Round ${notice.round}: ${notice.finished.length} finished, ${notice.stopped.length} stopped. The worker summary is queued until the Leader is idle.`,
        level: "info",
      });
    }
  }

  /**
   * Dashboard only, for the run it shows: once every worker of the round has settled, creates one
   * persisted completion notice and delivers it to the Leader (advanceCompletionNotice). The notice
   * lives in the run record, so a poll, a reopened dashboard or a second dashboard never adds another.
   */
  watchWorkerCompletion(r, cx) {
    if (props()?.mode !== "dashboard") return;
    if (!r || r.phase !== "running" || !(r.tasks ?? []).length) return;
    this.refreshCoreFacts(cx);
    const facts = this.freshCoreFacts();
    const notice = r.completionNotice ?? null;
    if (isActiveNotice(notice)) {
      this.advanceCompletionNotice(r, notice, facts, cx);
      return;
    }
    if (!facts || this.dispatching.has(r.id)) return;
    const entries = this.completionEntries(r, facts);
    const outcome = workerRoundOutcome(entries);
    if (!outcome) return;
    const round = r.round || 0;
    const workers = entries.map(({ id, status, attempt }) => ({ id, status, attempt }));
    const key = noticeKey(r.id, round, workers);
    if (key === r.completionLastKey) return;
    // Pin the Leader as resolved now; delivery goes only to this terminal.
    const leaderTerminal = this.leaderTerminalOf(r) ?? null;
    this.patchRun(r.id, (fresh) => {
      if (isActiveNotice(fresh.completionNotice) || fresh.phase !== "running" || (fresh.round || 0) !== round) return null;
      if (fresh.completionLastKey === key) return null;
      return {
        ...fresh,
        completionNotice: {
          key,
          runId: r.id,
          round,
          leaderTerminal: fresh.leaderTerminal && leaderTerminal && fresh.leaderTerminal !== leaderTerminal ? null : leaderTerminal,
          workers,
          finished: outcome.finished,
          stopped: outcome.stopped,
          text: buildCompletionSummary({ round, workers, finished: outcome.finished, stopped: outcome.stopped }),
          state: "pending",
          attempts: 0,
          createdAt: Date.now(),
          claim: null,
          waiting: null,
        },
      };
    });
    cx.notify();
  }

  /** Moves an active notice one step: supersede, wait, claim, or send (never two sends at once). */
  advanceCompletionNotice(r, notice, facts, cx) {
    const runId = r.id;
    const key = notice.key;
    const now = Date.now();
    if (notice.state === "sending") {
      if (this.noticeSends.has(key)) return;
      // The sending dashboard went away mid-send: the text may have been typed, so never resend.
      if (now - (notice.sendingAt ?? 0) > SENDING_STALE_MS) {
        this.patchNotice(runId, key, (n, fresh) => (n.state === "sending" ? {
          completionNotice: { ...n, state: "uncertain", lastIssue: "the dashboard sending it closed before hc send finished" },
          completionReported: this.reportedWith(fresh, n),
          completionLastKey: key,
        } : null));
        cx.notify();
      }
      return;
    }
    const stale = this.completionNoticeStale(r, notice);
    if (stale) {
      this.patchNotice(runId, key, (n) => (n.state !== "sending" ? { completionNotice: { ...n, state: "superseded", lastIssue: stale, supersededAt: now } } : null));
      cx.notify();
      return;
    }
    if (notice.state !== "pending") return; // failed / uncertain wait for a person
    if (notice.nextAt && now < notice.nextAt) return;

    // Delivery preconditions: the original Leader, ready for input, with the round still settled.
    const resolved = this.leaderTerminalOf(r);
    const pinned = notice.leaderTerminal ?? null;
    if (!pinned) {
      if (resolved && (!r.leaderTerminal || r.leaderTerminal === resolved)) {
        this.patchNotice(runId, key, (n) => (n.state === "pending" && !n.leaderTerminal ? { completionNotice: { ...n, leaderTerminal: resolved } } : null));
      } else {
        this.setNoticeWaiting(runId, notice, { reachable: false, reason: "the Leader terminal is not known" });
      }
      return;
    }
    if (resolved !== pinned || (r.leaderTerminal && r.leaderTerminal !== pinned)) {
      this.setNoticeWaiting(runId, notice, { reachable: false, reason: `the Leader is no longer terminal ${pinned}` });
      return;
    }
    if (r.leaderLimit) return this.setNoticeWaiting(runId, notice, { reachable: true, reason: "the Leader hit a usage limit" });
    if (this.dispatching.has(runId)) return this.setNoticeWaiting(runId, notice, { reachable: true, reason: "a plan is being dispatched" });
    if (!facts) return;
    const current = this.completionEntries({ ...r, completionReported: {} }, facts).filter((e) => (notice.workers ?? []).some((w) => w.id === e.id));
    if (!workerRoundOutcome(current)) {
      const busy = current.find((e) => e.status === "working" || e.status === "blocked" || e.status === "unknown" || (e.status === "idle" && !e.settledTurn));
      return this.setNoticeWaiting(runId, notice, { reachable: true, reason: `worker ${busy?.id ?? "?"} is ${busy?.status ?? "active"} again` });
    }
    const ready = leaderReadiness(facts, pinned);
    if (!ready.ready) return this.setNoticeWaiting(runId, notice, ready);

    // Claim, then send on a later poll only if no other dashboard took the claim meanwhile.
    const claim = notice.claim ?? null;
    if (!claim || (claim.by !== this.viewId && now - claim.at > CLAIM_STALE_MS)) {
      this.patchNotice(runId, key, (n) => (n.state === "pending" && (n.claim?.by ?? null) === (claim?.by ?? null)
        ? { completionNotice: { ...n, claim: { by: this.viewId, at: now }, waiting: null } }
        : null));
      return;
    }
    if (claim.by !== this.viewId || now - claim.at < CLAIM_SETTLE_MS) return;
    const taken = this.patchNotice(runId, key, (n) => (n.state === "pending" && n.claim?.by === this.viewId
      ? { completionNotice: { ...n, state: "sending", sendingAt: now, sendingBy: this.viewId, waiting: null } }
      : null));
    if (!taken) return;
    this.noticeSends.add(key);
    cx.notify();
    cx.spawn(async (cx) => {
      let res = null;
      let timedOut = false;
      let error = null;
      try {
        res = await withTimeout(cx, hc(["send", "--json", "--if", "idle", pinned, notice.text]), "hc send to the Leader", SEND_TIMEOUT_MS);
      } catch (e) {
        if (/did not finish within/.test(String(e?.message ?? e))) timedOut = true;
        else error = e;
      }
      const verdict = classifySendResult(res, { timedOut, error });
      this.noticeSends.delete(key);
      this.finishCompletionSend(runId, key, verdict);
      cx.notify();
    });
  }

  /** Records a send's verdict: delivered, retry later (clearly undelivered), failed, or uncertain. */
  finishCompletionSend(runId, key, verdict) {
    const now = Date.now();
    let outcome = null;
    this.patchNotice(runId, key, (n, fresh) => {
      if (n.state !== "sending" || n.sendingBy !== this.viewId) return null;
      const attempts = (n.attempts ?? 0) + 1;
      if (verdict.result === "delivered") {
        outcome = "delivered";
        return {
          completionNotice: { ...n, state: "delivered", attempts, deliveredAt: now, lastIssue: null, claim: null },
          completionReported: this.reportedWith(fresh, n),
          completionLastKey: key,
        };
      }
      if (verdict.result === "undelivered") {
        if (attempts >= MAX_SEND_ATTEMPTS) {
          outcome = "failed";
          return { completionNotice: { ...n, state: "failed", attempts, lastIssue: verdict.detail, claim: null, failedAt: now } };
        }
        outcome = "retry";
        return { completionNotice: { ...n, state: "pending", attempts, lastIssue: verdict.detail, claim: null, nextAt: now + retryDelayMs(attempts) } };
      }
      // Ambiguous: it may have been typed. Never resend on our own; a person decides.
      outcome = "uncertain";
      return {
        completionNotice: { ...n, state: "uncertain", attempts, lastIssue: verdict.detail, claim: null },
        completionReported: this.reportedWith(fresh, n),
        completionLastKey: key,
      };
    });
    const r = getRun(store, runId);
    const name = r?.repoName ?? runId;
    if (outcome === "failed") {
      notify({ title: "Stampede could not reach the Leader", body: `${name}: the worker summary was not delivered after ${MAX_SEND_ATTEMPTS} tries (${verdict.detail}). Retry from the dashboard.`, level: "error" });
    } else if (outcome === "uncertain") {
      notify({ title: "Stampede worker summary may not have arrived", body: `${name}: ${verdict.detail}. Check the Leader before sending again from the dashboard.`, level: "info" });
    } else if (outcome === "retry") {
      warn(`run ${runId}: worker summary not delivered (${verdict.detail}); will retry.`);
    }
  }

  /** Dashboard button: send a failed or uncertain notice again (still through every delivery check). */
  retryCompletionNotice(runId, cx) {
    const r = getRun(store, runId);
    const n = r?.completionNotice;
    if (!n || (n.state !== "failed" && n.state !== "uncertain")) return;
    this.patchNotice(runId, n.key, (cur) => (cur.state === "failed" || cur.state === "uncertain"
      ? { completionNotice: { ...cur, state: "pending", attempts: 0, nextAt: null, claim: null, waiting: null, lastIssue: null, manualRetryAt: Date.now() } }
      : null));
    cx.notify();
  }

  /** Dashboard button: stop trying; the person reports the round to the Leader themselves. */
  dismissCompletionNotice(runId, cx) {
    const r = getRun(store, runId);
    const n = r?.completionNotice;
    if (!n || (n.state !== "failed" && n.state !== "uncertain")) return;
    this.patchNotice(runId, n.key, (cur, fresh) => (cur.state === "failed" || cur.state === "uncertain"
      ? { completionNotice: { ...cur, state: "dismissed", dismissedAt: Date.now() }, completionReported: this.reportedWith(fresh, cur), completionLastKey: cur.key }
      : null));
    cx.notify();
  }

  /** True when a done worktree task has commits on its branch beyond its base (it finished). */
  async taskHasCommits(r, task) {
    if (this.taskSameCheckout(r, task) || !task.worktree || !task.baseBranch) return false;
    const res = await gitExec(task.worktree, ["rev-list", "--count", `${task.baseBranch}..HEAD`], r.machine);
    return res.ok && Number(res.out) > 0;
  }

  watchLeaderLimit(r, now, cx) {
    const key = `${r.id}:leader`;
    const terminal = this.leaderTerminalOf(r);
    if (!terminal) return;
    const leaderStatus = (typeof agents === "function" ? agents() : []).find((a) => a.address === terminal)?.status;
    if (leaderStatus === "working") {
      if (r.leaderLimit || r.leaderGitAccess) this.patchRun(r.id, (x) => ({ ...x, leaderLimit: null, leaderGitAccess: null }));
      return;
    }
    const cache = this.limitCache[key];
    if (cache && (cache.pending || now - cache.at < LIMIT_READ_INTERVAL_MS)) return;
    this.limitCache[key] = { pending: true, at: now };
    cx.spawn(async (cx) => {
      let info = null;
      let gitInfo = null;
      let ok = false;
      try {
        const res = await hc(["read", "--lines", "40", terminal]);
        ok = res.code === 0;
        if (ok) {
          info = detectUsageLimit(r.leader, res.stdout ?? "", Date.now());
          gitInfo = detectGitAccessDenied(res.stdout ?? "");
        }
      } catch (e) {
        warn(`usage-limit read of the Leader failed:`, String(e));
      } finally {
        this.limitCache[key] = { pending: false, at: Date.now() };
      }
      if (!ok) return;
      this.recordLeaderGitAccess(r.id, terminal, gitInfo);
      const fresh = getRun(store, r.id);
      if (!fresh || !isLivePhase(fresh.phase)) return;
      if (!info) {
        if (fresh.leaderLimit) putRun(store, { ...fresh, leaderLimit: null });
        cx.notify();
        return;
      }
      const book = createLimitBook(fresh.limits);
      book.mark(info.harness, info);
      const notifyKey = `${info.harness}:${info.resetAt ?? info.line}`;
      const next = {
        ...fresh,
        limits: book.snapshot(),
        leaderLimit: { harness: info.harness, kind: info.kind, resetAt: info.resetAt, line: info.line, at: Date.now() },
      };
      if (fresh.leaderLimitNotified !== notifyKey) {
        next.leaderLimitNotified = notifyKey;
        notify({
          title: "Stampede Leader hit a usage limit",
          body: `${fresh.repoName}: Leader (${info.harness}) ${resetText(info.resetAt)}. The Leader is not switched automatically.`,
          level: "error",
        });
      }
      putRun(store, next);
      cx.notify();
    });
  }

  /** Read-modify-write of one run record (no await in between). */
  patchRun(runId, fn) {
    const fresh = getRun(store, runId);
    if (!fresh) return null;
    const next = fn(fresh);
    if (next) putRun(store, next);
    return next;
  }

  /** Read-modify-write of one task in a run record. */
  updateTask(runId, taskId, fn) {
    return this.patchRun(runId, (r) => ({ ...r, tasks: (r.tasks ?? []).map((x) => (x.id === taskId ? fn(x) : x)) }));
  }

  /** Flags a worker whose git was refused file access; notifies once per task terminal. */
  recordWorkerGitAccess(runId, taskId, terminal, info) {
    const fresh = getRun(store, runId);
    if (!fresh || !isLivePhase(fresh.phase)) return;
    const task = (fresh.tasks ?? []).find((x) => x.id === taskId);
    if (!task || task.finished || task.merged) return;
    const first = task.gitAccessNotified !== terminal;
    this.updateTask(runId, taskId, (x) => ({
      ...x,
      gitAccess: { line: info.line, path: info.path, terminal, at: Date.now() },
      gitAccessNotified: terminal,
    }));
    if (first) {
      const n = gitAccessNotice(`Task ${taskId} (${task.preferred_harness})`, this.failoverFolder(fresh, task), info);
      notify({ title: n.title, body: n.body, level: "error" });
    }
  }

  /** Sets or clears the Leader's git-access flag from its latest screen; notifies once per terminal. */
  recordLeaderGitAccess(runId, terminal, info) {
    const fresh = getRun(store, runId);
    if (!fresh || !isLivePhase(fresh.phase)) return;
    if (!info) {
      if (fresh.leaderGitAccess) putRun(store, { ...fresh, leaderGitAccess: null });
      return;
    }
    const first = fresh.leaderGitAccessNotified !== terminal;
    putRun(store, {
      ...fresh,
      leaderGitAccess: { line: info.line, path: info.path, terminal, at: Date.now() },
      leaderGitAccessNotified: terminal,
    });
    if (first) {
      const n = gitAccessNotice(`The Leader (${fresh.leader})`, fresh.repo, info);
      notify({ title: n.title, body: n.body, level: "error" });
    }
  }

  /** Marks the harness in the run's book, flags the task, notifies once per (run, task, harness), maybe fails over. */
  recordWorkerLimit(runId, taskId, harness, info, cx) {
    const fresh = getRun(store, runId);
    if (!fresh || !isLivePhase(fresh.phase)) return;
    const task = (fresh.tasks ?? []).find((x) => x.id === taskId);
    // Ignore a stale read: the task finished or already moved to another harness.
    if (!task || task.finished || task.merged || task.preferred_harness !== harness) return;
    const book = createLimitBook(fresh.limits);
    book.mark(harness, info);
    const h = normalizeHarnessKind(harness);
    const notified = Array.isArray(task.limitNotified) ? task.limitNotified : [];
    const first = !notified.includes(h);
    const limitHit = { harness: h, kind: info.kind, resetAt: info.resetAt, line: info.line, at: Date.now() };
    putRun(store, {
      ...fresh,
      limits: book.snapshot(),
      tasks: fresh.tasks.map((x) => (x.id === taskId ? { ...x, limitHit, limitNotified: first ? [...notified, h] : notified } : x)),
    });
    const auto = (shared(SETUP_KEY) ?? {}).autoFailover === true;
    if (first) {
      notify({
        title: "Stampede worker hit a usage limit",
        body: `Task ${taskId} (${harness}) ${resetText(info.resetAt)}.${auto ? " Switching to a fallback harness." : " Use Switch on the dashboard to move it to another harness."}`,
        level: "info",
      });
    }
    if (auto) this.failoverTask(runId, taskId, cx);
  }

  /** The harness a limited task would switch to, or a reason it cannot: { target } | { reason }. */
  failoverTarget(r, task, now = Date.now()) {
    const folderIssue = this.failoverFolderIssue(r, task);
    if (folderIssue) return { reason: `no fallback available: ${folderIssue}` };
    if ((task.switchedFrom ?? []).length >= MAX_FAILOVER_SWITCHES_PER_TASK) {
      return { reason: `switch limit reached (${MAX_FAILOVER_SWITCHES_PER_TASK}/${MAX_FAILOVER_SWITCHES_PER_TASK})` };
    }
    const target = pickFallback(task.preferred_harness, task.fallback ?? [], r.workers ?? [], createLimitBook(r.limits), now);
    return target ? { target } : { reason: "no fallback available" };
  }

  /** The folder a replacement worker opens in: the task's worktree, or run.repo for same-checkout runs. */
  failoverFolder(r, task) {
    return this.taskSameCheckout(r, task) ? (task.launchRepo ?? r.repo) : (task.worktree ?? null);
  }

  /** A task's own isolation (stored at launch); older tasks follow the run. */
  taskSameCheckout(r, task) {
    return typeof task?.sameCheckout === "boolean" ? task.sameCheckout : Boolean(r?.sameCheckout);
  }

  /** Terminals shown in panes, with their tab, folder and core state (terminals()). */
  workerTerminalList() {
    const core = new Map();
    for (const t of typeof terminals === "function" ? terminals() : []) {
      const addr = t?.address ?? t?.id;
      if (addr) core.set(addr, t);
    }
    return panes()
      .filter((p) => p?.terminal)
      .map((p) => {
        const c = core.get(p.terminal);
        return { terminal: p.terminal, tab: p.tab, cwd: p.cwd ?? c?.cwd ?? null, state: c?.state ?? null };
      });
  }

  /** Terminals other tasks of this run (and its Leader) already own, plus `extra`. */
  claimedTerminals(r, taskId, extra = []) {
    const out = new Set(extra.filter(Boolean));
    for (const t of r?.tasks ?? []) if (t.id !== taskId && t.terminal) out.add(t.terminal);
    if (r?.leaderTerminal) out.add(r.leaderTerminal);
    return out;
  }

  /** When the task's worker was last opened (dispatch, relaunch or failover), or null. */
  taskLaunchedAt(task) {
    const times = [task?.launchedAt, task?.relaunchedAt, task?.switchedAt].filter((n) => typeof n === "number");
    return times.length ? Math.max(...times) : null;
  }

  /** The live worker a launched task's tab name and folder point at: { terminal, tabId, spaceId } | null. */
  lookupWorkerIds(r, task, exclude = []) {
    const folder = this.failoverFolder(r, task);
    if (!task?.tabName || !folder) return null;
    return matchLaunchedWorker({
      spaces: spaces(),
      terminals: this.workerTerminalList(),
      tabName: task.tabName,
      folder,
      spaceId: task.spaceId ?? null,
      tabId: task.tabId ?? null,
      claimed: this.claimedTerminals(r, task.id, exclude),
    });
  }

  /** Fills a task's missing tab/space ids from the panes of its known terminal. */
  idsFromTerminal(terminal) {
    const pane = panes().find((p) => p.terminal === terminal);
    if (!pane?.tab) return null;
    const space = spaces().find((s) => (s.tabs ?? []).some((t) => t.id === pane.tab));
    return { terminal, tabId: pane.tab, spaceId: space?.id ?? null };
  }

  /**
   * One lookup of a task's missing ids; writes only the missing ids. Returns true when the task's
   * terminal is (now) known. Never launches, closes or messages anything.
   */
  fillWorkerIds(runId, taskId, exclude = []) {
    const r = getRun(store, runId);
    const task = (r?.tasks ?? []).find((x) => x.id === taskId);
    if (!r || !task || task.launchError || task.resourceQueue) return true;
    if (task.terminal && task.tabId && task.spaceId) return true;
    const found = task.terminal ? this.idsFromTerminal(task.terminal) : this.lookupWorkerIds(r, task, exclude);
    if (!found) return Boolean(task.terminal);
    this.updateTask(runId, taskId, (x) => ({
      ...x,
      terminal: x.terminal ?? found.terminal,
      tabId: x.tabId ?? found.tabId ?? null,
      spaceId: x.spaceId ?? found.spaceId ?? null,
    }));
    return true;
  }

  /**
   * After a tab.new / space.new that did not report every id: retries the lookup (cx timers) until
   * the terminal shows up, else warns. `exclude`: the task's previous terminals (relaunch/failover).
   */
  resolveLaunchedWorker(runId, taskId, cx, exclude = [], launchedAt = null, attempt = 0) {
    const task = (getRun(store, runId)?.tasks ?? []).find((x) => x.id === taskId);
    if (!task) return;
    const stamp = launchedAt ?? this.taskLaunchedAt(task);
    // A newer launch of this task has its own lookup.
    if (attempt > 0 && this.taskLaunchedAt(task) !== stamp) return;
    let done = false;
    try {
      done = this.fillWorkerIds(runId, taskId, exclude);
    } catch (e) {
      warn(`run ${runId} task ${taskId}: worker id lookup failed:`, String(e));
    }
    if (done) {
      if (attempt > 0) cx.notify();
      return;
    }
    if (attempt >= LAUNCH_ID_RETRIES) {
      warn(`run ${runId} task ${taskId}: no terminal found for tab "${task.tabName}" after ${Math.round((LAUNCH_ID_RETRIES * LAUNCH_ID_RETRY_MS) / 1000)} s; its ids stay unknown.`);
      return;
    }
    cx.timer.after(LAUNCH_ID_RETRY_MS, (cx) => this.resolveLaunchedWorker(runId, taskId, cx, exclude, stamp, attempt + 1));
  }

  /** Heals tasks of a live run whose terminal was never recorded (at most once per 10 s per run). */
  repairWorkerIds(r) {
    if (!r || !isLivePhase(r.phase)) return false;
    const now = Date.now();
    if (now - (this.idRepairAt.get(r.id) ?? 0) < ID_REPAIR_INTERVAL_MS) return false;
    const missing = (r.tasks ?? []).filter((t) => !t.terminal && !t.launchError && !t.merged && !t.resourceQueue && !t.resourceStarting && (t.tabName || t.worktree));
    if (!missing.length) return false;
    this.idRepairAt.set(r.id, now);
    let changed = false;
    for (const t of missing) {
      const before = (getRun(store, r.id)?.tasks ?? []).find((x) => x.id === t.id);
      if (this.fillWorkerIds(r.id, t.id) && !before?.terminal) changed = true;
    }
    return changed;
  }

  /**
   * A task whose ids are not known yet but which may well be running: launched under 60 s ago, or
   * its tab name + folder match a live terminal. Counts as running and never offers Relaunch.
   */
  launchPending(r, task) {
    if (!task || task.terminal || task.launchError || task.resourceQueue) return false;
    const at = this.taskLaunchedAt(task);
    if (at != null && Date.now() - at < LAUNCH_GRACE_MS) return true;
    try {
      return Boolean(this.lookupWorkerIds(r, task));
    } catch {
      return false;
    }
  }

  /** Sync part of the worker-folder rule for a replacement; null when the folder may be used. */
  failoverFolderIssue(r, task) {
    if (task.launchError) return task.launchError;
    const folder = this.failoverFolder(r, task);
    if (!folder) return "the task has no worktree";
    const userHome = (r.machine && this.remoteHomes[r.machine]) || home();
    if (isHomeFolder(folder, userHome)) return `refusing to launch workers in the home folder ${folder}`;
    return null;
  }

  /** Async part: the folder must exist and be inside a git repo on the run's machine. */
  async failoverFolderCheck(r, task) {
    const folder = this.failoverFolder(r, task);
    const detected = await detectRepo(folder, r.machine ?? null).catch(() => null);
    if (!detected) return `${folder} does not exist or is not a git repository`;
    const userHome = await this.homeOn(r.machine ?? null).catch(() => null);
    if (userHome && isHomeFolder(detected.top, userHome)) return `refusing to launch workers in the home folder ${detected.top}`;
    return null;
  }

  /** Replacement attempts keep the original assignment and must reserve it before starting. */
  reserveReplacementResources(r, task) {
    if (task.resourceQueue || task.resourceStarting) return false;
    const locks = taskResourceLockNames(task);
    if (!locks.length) return true;
    const held = this.heldResourceLocks(r, task.id);
    if (locks.some((lock) => held.has(lock))) return false;
    this.updateTask(r.id, task.id, (row) => ({ ...row, resourceStarting: true }));
    return true;
  }

  /**
   * Stops the limited agent and starts the fallback harness in the same folder and space. The
   * worktree is kept as is; the new agent is told to pick up the in-progress work.
   */
  failoverTask(runId, taskId, cx) {
    const key = `${runId}:${taskId}`;
    if (this.switching.has(key)) return;
    const r = getRun(store, runId);
    const task = (r?.tasks ?? []).find((x) => x.id === taskId);
    if (!r || !task || !isLivePhase(r.phase)) return;
    const pick = this.failoverTarget(r, task);
    if (!pick.target) {
      this.updateTask(runId, taskId, (x) => ({ ...x, failoverIssue: pick.reason }));
      cx.notify();
      return;
    }
    const target = pick.target;
    const old = task.preferred_harness;
    const live = this.findWorkerLiveStatus(r, task);
    if (!this.reserveReplacementResources(r, task)) return;
    this.switching.add(key);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // Check the folder before stopping the limited agent, so a refused switch leaves it as is.
        const folderIssue = await this.failoverFolderCheck(r, task);
        if (folderIssue) {
          this.updateTask(runId, taskId, (x) => ({ ...x, failoverIssue: `no fallback available: ${folderIssue}` }));
          return;
        }
        if (live?.terminal) {
          try {
            await hc(["keys", live.terminal, "ctrl+c"]);
            await hc(["keys", live.terminal, "ctrl+c"]);
            await hc(["send", live.terminal, "exit"]);
          } catch (e) {
            warn(`stopping ${old} for ${taskId} failed:`, String(e));
          }
        }
        const sameCheckout = this.taskSameCheckout(r, task);
        let baseBranch = task.baseBranch;
        if (!baseBranch) {
          const b = await gitExec(r.repo, ["rev-parse", "--abbrev-ref", "HEAD"], r.machine);
          baseBranch = b.ok && b.out ? b.out : "HEAD";
        }
        // The old model and effort belong to the old harness; the fallback runs with its own default.
        const launchTask = { ...task, model: undefined, effort: undefined };
        const prompt = [
          `Note: a previous agent (${old}) hit a usage limit partway through this task.`,
          `Run git status and git diff first, keep any good in-progress work, and continue from there. Do not reset the worktree.`,
          ``,
          buildWorkerPrompt(task, baseBranch, sameCheckout, this.leaseOfRun(r, task)),
        ].join("\n");
        const tabName = `${taskId} (${target})`;
        const res = run("tab.new", {
          name: tabName,
          space: task.spaceId ?? live?.spaceId ?? r.spaceId ?? undefined,
          folder: this.failoverFolder(r, task),
          argv: argvForTask(this.agentFor(target), launchTask),
          task: prompt,
        });
        this.updateTask(runId, taskId, (x) => {
          const { model: _m, effort: _e, modelSource: _s, failoverIssue: _f, gitAccess: _g, ...rest } = x;
          return {
            ...rest,
            preferred_harness: target,
            switchedFrom: [...(x.switchedFrom ?? []), old],
            tabName,
            tabId: res?.tab ?? null,
            terminal: res?.terminal ?? null,
            spaceId: res?.space ?? x.spaceId ?? null,
            baseBranch,
            limitHit: null,
            switchedAt: Date.now(),
          };
        });
        if (!(res?.tab && res?.terminal && res?.space)) {
          this.resolveLaunchedWorker(runId, taskId, cx, [task.terminal, live?.terminal]);
        }
        delete this.trustCache[key];
        delete this.blockState[key];
        delete this.limitCache[key];
        notify({
          title: "Stampede switched a worker",
          body: `Task ${taskId}: ${old} hit a usage limit; continued with ${target} in the same ${sameCheckout ? "checkout" : "worktree"}.`,
          level: "info",
        });
      } catch (e) {
        warn(`failover of ${taskId} failed:`, String(e));
        this.updateTask(runId, taskId, (x) => ({ ...x, failoverIssue: `switch failed: ${String(e)}` }));
      } finally {
        if (task.needs?.length) this.updateTask(runId, taskId, (row) => ({ ...row, resourceStarting: false }));
        this.switching.delete(key);
        cx.notify();
      }
    });
  }

  /** Unfinished tasks the dashboard would offer Relaunch for right now (same status rule as each task card). */
  relaunchableTasks(r) {
    if (!r || !isLivePhase(r.phase)) return [];
    return (r.tasks ?? []).filter((task) => {
      if (task.finished || task.merged || this.switching.has(`${r.id}:${task.id}`)) return false;
      const st = task.launchError ? "blocked" : (this.findWorkerLiveStatus(r, task)?.status ?? "unknown");
      return this.canRelaunch(st, task, r);
    });
  }

  /** Relaunch every relaunchable task, e.g. after restarting the core to replace a broken terminal holder. */
  relaunchAll(runId, cx) {
    const r = getRun(store, runId);
    for (const task of this.relaunchableTasks(r)) this.relaunchTask(runId, task.id, cx);
    cx.notify();
  }

  /** The dashboard offers Relaunch for a failed/blocked task or one whose terminal is gone, never a working one. */
  canRelaunch(st, task, r = null) {
    if (st === "working" || task?.resourceQueue || task?.resourceStarting) return false;
    if (r && this.launchPending(r, task)) return false;
    return st === "blocked" || st === "gone" || st === "failed" || Boolean(task?.launchError);
  }

  /**
   * The relaunched worker's worktree: the task's own one when it still exists on the task branch,
   * else recreated from the task branch (or, if that branch is gone, from the task's base).
   * { ok: true, path } or { ok: false, reason }.
   */
  async relaunchWorktree(r, task, baseBranch) {
    const on = r.machine ?? null;
    const slug = String(task.branch ?? `stampede/${task.id}`).replace(/[^A-Za-z0-9._-]+/g, "-");
    const branch = task.branch ?? `stampede/${task.id}`;
    const oldPath = task.worktree;
    const oldRepo = oldPath ? await detectRepo(oldPath, on).catch(() => null) : null;
    if (oldRepo && oldRepo.top === oldPath && oldRepo.main === r.repo) {
      const head = await gitExec(oldPath, ["rev-parse", "--abbrev-ref", "HEAD"], on);
      if (head.ok && head.out === branch) return { ok: true, path: oldPath, root: task.worktreeRoot, reused: true };
      return { ok: false, reason: `${oldPath} is on ${head.out || "an unknown branch"}, not ${branch}` };
    }
    const root = await this.prepareWorktreeRoot(r.repo, on);
    const wtPath = `${root}/${slug}`;
    const volumeIssue = await this.worktreeTargetIssue(r.repo, wtPath, on);
    if (volumeIssue) return { ok: false, reason: volumeIssue };
    // A worktree folder that was deleted is still registered until pruned.
    await gitExec(r.repo, ["worktree", "prune"], on);
    const exists = (await gitExec(r.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], on)).ok;
    const args = exists ? ["worktree", "add", wtPath, branch] : ["worktree", "add", "-b", branch, wtPath, baseBranch];
    const added = await gitExec(r.repo, args, on);
    if (!added.ok) return { ok: false, reason: `git worktree add failed: ${firstLine(added.err) || "unknown error"}` };
    await this.linkNodeModules(r.repo, wtPath, on);
    return { ok: true, path: wtPath, root, reused: false };
  }

  /**
   * Opens a fresh worker for a task (dashboard "Relaunch"): same harness (its current failover
   * harness), model and effort, in the same worktree and branch (recreated from the branch when the
   * folder is gone) or the shared checkout. Never relaunches a task whose terminal is live and working.
   */
  relaunchTask(runId, taskId, cx) {
    const key = `${runId}:${taskId}`;
    if (this.switching.has(key)) return;
    const r = getRun(store, runId);
    const task = (r?.tasks ?? []).find((x) => x.id === taskId);
    if (!r || !task || !isLivePhase(r.phase) || task.resourceQueue || task.resourceStarting) return;
    const live = this.findWorkerLiveStatus(r, task);
    if ((live?.terminal && live.status === "working") || this.launchPending(r, task)) {
      this.updateTask(runId, taskId, (x) => ({ ...x, relaunchIssue: "still working; not relaunched" }));
      cx.notify();
      return;
    }
    if (!this.reserveReplacementResources(r, task)) {
      this.updateTask(runId, taskId, (x) => ({ ...x, relaunchIssue: "The assigned resources are in use." }));
      cx.notify();
      return;
    }
    this.switching.add(key);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const on = r.machine ?? null;
        const sameCheckout = this.taskSameCheckout(r, task);
        const repo = task.launchRepo ?? r.repo;
        let baseBranch = task.baseBranch;
        if (!baseBranch) {
          const b = await gitExec(repo, ["rev-parse", "--abbrev-ref", "HEAD"], on);
          baseBranch = b.ok && b.out ? b.out : "HEAD";
        }
        let folder = repo;
        let worktree = task.worktree ?? null;
        let worktreeRoot = task.worktreeRoot ?? null;
        if (!sameCheckout) {
          const wt = await this.relaunchWorktree({ ...r, repo }, task, baseBranch);
          if (!wt.ok) {
            this.updateTask(runId, taskId, (x) => ({ ...x, relaunchIssue: `relaunch failed: ${wt.reason}` }));
            return;
          }
          folder = worktree = wt.path;
          worktreeRoot = wt.root ?? null;
        }
        // Same folder rule as dispatch and failover: a git repository, never the home folder.
        const detected = await detectRepo(folder, on).catch(() => null);
        const userHome = await this.homeOn(on).catch(() => null);
        const folderIssue = !detected
          ? `${folder} does not exist or is not a git repository`
          : userHome && (isHomeFolder(folder, userHome) || isHomeFolder(detected.top, userHome))
            ? `refusing to launch workers in the home folder ${detected.top}`
            : null;
        if (folderIssue) {
          this.updateTask(runId, taskId, (x) => ({ ...x, relaunchIssue: `relaunch failed: ${folderIssue}` }));
          return;
        }
        // Re-check just before opening: the old worker must not have started working meanwhile.
        const latestRun = getRun(store, runId) ?? r;
        const latestTask = (latestRun.tasks ?? []).find((x) => x.id === taskId) ?? task;
        const now = this.findWorkerLiveStatus(latestRun, latestTask);
        if ((now?.terminal && now.status === "working") || this.launchPending(latestRun, latestTask)) {
          this.updateTask(runId, taskId, (x) => ({ ...x, relaunchIssue: "still working; not relaunched" }));
          return;
        }
        // A leftover (blocked or idle) agent is stopped so two workers never share the folder.
        if (now?.terminal && now.status !== "gone") {
          try {
            await hc(["keys", now.terminal, "ctrl+c"]);
            await hc(["keys", now.terminal, "ctrl+c"]);
            await hc(["send", now.terminal, "exit"]);
          } catch (e) {
            warn(`stopping the old worker of ${taskId} failed:`, String(e));
          }
        }
        const harness = latestTask.preferred_harness;
        const promptTask = {
          ...latestTask,
          request: `${latestTask.request ?? ""}\nThis is a relaunch of task ${taskId}; check git status and the branch log before starting.`,
        };
        const prompt = buildWorkerPrompt(promptTask, baseBranch, sameCheckout, this.leaseOfRun(latestRun, latestTask));
        const tabName = `${taskId} (${harness})`;
        const argv = argvForTask(this.agentFor(harness), latestTask);
        const liveSpaces = spaces();
        const spaceAlive = Boolean(latestTask.spaceId) && liveSpaces.some((s) => s.id === latestTask.spaceId);
        const runSpaceAlive = latestRun.spaceId != null && liveSpaces.some((s) => s.id === latestRun.spaceId);
        // The task keeps the placement it started with (tasks from before the field opened in spaces).
        const placement = taskWorkerPlacement(latestTask);
        const target = workerLaunchTarget({
          isolation: sameCheckout ? "tabs" : "worktrees",
          placement,
          runSpace: latestRun.spaceId ?? null,
          taskSpace: latestTask.spaceId ?? null,
          runSpaceAlive,
          taskSpaceAlive: spaceAlive,
        });
        if (!sameCheckout && placement === "tabs" && target.kind === "space") {
          warn(`relaunch of ${taskId}: neither the run's space nor the task's old space is open; opening a new space.`);
        }
        const res = target.kind === "tab"
          ? run("tab.new", { name: tabName, space: target.space ?? undefined, folder, argv, task: prompt })
          : run("space.new", { folder, machine: latestRun.machine, tab: tabName, argv, task: prompt });
        this.updateTask(runId, taskId, (x) => {
          const { launchError: _l, relaunchIssue: _r, limitHit: _h, failoverIssue: _f, finished: _d, gitAccess: _g, ...rest } = x;
          return {
            ...rest,
            tabName,
            tabId: res?.tab ?? null,
            terminal: res?.terminal ?? null,
            spaceId: res?.space ?? (target.kind === "tab" ? target.space : null) ?? null,
            ...(sameCheckout ? {} : { worktree, worktreeRoot }),
            baseBranch,
            relaunchCount: (x.relaunchCount ?? 0) + 1,
            relaunchedAt: Date.now(),
          };
        });
        if (!(res?.tab && res?.terminal && res?.space)) {
          this.resolveLaunchedWorker(runId, taskId, cx, [now?.terminal, latestTask.terminal]);
        }
        delete this.trustCache[key];
        delete this.blockState[key];
        delete this.limitCache[key];
        notify({
          title: "Stampede relaunched a worker",
          body: `Task ${taskId} (${harness}) restarted in the same ${sameCheckout ? "checkout" : "worktree"}.`,
          level: "info",
        });
      } catch (e) {
        warn(`relaunch of ${taskId} failed:`, String(e));
        this.updateTask(runId, taskId, (x) => ({ ...x, relaunchIssue: `relaunch failed: ${String(e?.message ?? e)}` }));
      } finally {
        if (task.needs?.length) this.updateTask(runId, taskId, (row) => ({ ...row, resourceStarting: false }));
        this.switching.delete(key);
        cx.notify();
      }
    });
  }

  notifyBlocked(task, isTrust) {
    notify({
      title: "Stampede worker needs you",
      body: isTrust
        ? `Task ${task.id} (${task.preferred_harness}) is waiting for folder trust.`
        : `Task ${task.id} (${task.preferred_harness}) is blocked.`,
      level: "info",
    });
  }

  sendTrustKeys(key, terminal, keys, cx) {
    if (!terminal || !keys?.length) return;
    Promise.resolve()
      .then(() => hc(["keys", terminal, ...keys]))
      .catch((e) => warn(`hc keys failed for ${terminal}:`, String(e)));
    // Drop the cached dialog; the next poll re-reads the screen.
    delete this.trustCache[key];
    cx.notify();
  }

  findWorkerLiveStatus(activeRun, task) {
    if (!task) return { spaceId: null, tabId: null, terminal: null, status: "unknown" };
    if (task.resourceQueue) return { spaceId: null, tabId: null, terminal: null, status: "waiting" };

    const allSpaces = spaces();
    const allPanes = panes();
    const allTerms = typeof terminals === "function" ? terminals() : [];
    const allAgents = typeof agents === "function" ? agents() : [];

    function inspectTerminal(termAddr) {
      if (!termAddr) return { live: false, status: "gone" };
      const ct = allTerms.find((x) => x.address === termAddr || x.id === termAddr);
      if (ct) {
        if (ct.state === "finished" || ct.state === "dead" || ct.state === "killed") {
          return { live: false, status: "gone" };
        }
        const s = ct.status;
        if (s === "working" || s === "blocked" || s === "done" || s === "idle") {
          return { live: true, status: s };
        }
        return { live: true, status: "idle" };
      }
      if (allTerms.length > 0) {
        return { live: false, status: "gone" };
      }
      const p = allPanes.find((x) => x.terminal === termAddr);
      if (p) {
        const s = p.status;
        if (s === "working" || s === "blocked" || s === "done" || s === "idle") {
          return { live: true, status: s };
        }
        return { live: true, status: "idle" };
      }
      return { live: false, status: "gone" };
    }

    function resolveLiveStatus(termStatus, paneStatus, tabStatus, agentStatus) {
      if (termStatus === "blocked" || paneStatus === "blocked" || tabStatus === "blocked" || agentStatus === "blocked") {
        return "blocked";
      }
      if (termStatus === "working" || paneStatus === "working" || tabStatus === "working" || agentStatus === "working") {
        return "working";
      }
      if (termStatus === "done" || paneStatus === "done" || tabStatus === "done" || agentStatus === "done") {
        return "done";
      }
      if (termStatus === "idle" || paneStatus === "idle" || tabStatus === "idle" || agentStatus === "idle") {
        return "idle";
      }
      return "idle";
    }

    function locate(tabId, termAddr) {
      let spaceId = null;
      let matchedTabId = tabId || null;
      let matchedTerm = termAddr || null;
      let tabStatus = null;
      let paneStatus = null;

      if (tabId) {
        for (const s of allSpaces) {
          const tb = (s.tabs ?? []).find((t) => t.id === tabId);
          if (tb) {
            spaceId = s.id;
            matchedTabId = tb.id;
            tabStatus = tb.status;
            const p = allPanes.find((x) => x.tab === tb.id && x.terminal);
            if (p) {
              if (!matchedTerm) matchedTerm = p.terminal;
              paneStatus = p.status;
            }
            break;
          }
        }
      }

      if (!spaceId && termAddr) {
        const p = allPanes.find((x) => x.terminal === termAddr);
        if (p) {
          paneStatus = p.status;
          matchedTabId = p.tab;
          for (const s of allSpaces) {
            const tb = (s.tabs ?? []).find((t) => t.id === p.tab);
            if (tb) {
              spaceId = s.id;
              tabStatus = tb.status;
              break;
            }
          }
        }
      }

      const ag = matchedTerm ? allAgents.find((a) => a.address === matchedTerm) : null;
      return { spaceId, tabId: matchedTabId, terminal: matchedTerm, tabStatus, paneStatus, agentStatus: ag?.status ?? null };
    }

    // 1. Look up by task.terminal first
    if (typeof task.terminal === "string" && task.terminal.trim()) {
      const termAddr = task.terminal.trim();
      const termState = inspectTerminal(termAddr);
      const loc = locate(task.tabId, termAddr);
      if (!termState.live) {
        return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: termAddr, status: "gone" };
      }
      const status = resolveLiveStatus(termState.status, loc.paneStatus, loc.tabStatus, loc.agentStatus);
      return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: termAddr, status };
    }

    // 2. Look up by task.tabId
    if (typeof task.tabId === "string" && task.tabId.trim()) {
      const loc = locate(task.tabId.trim(), null);
      if (!loc.spaceId) {
        return { spaceId: null, tabId: task.tabId, terminal: null, status: "gone" };
      }
      if (loc.terminal) {
        const termState = inspectTerminal(loc.terminal);
        if (!termState.live) {
          return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: loc.terminal, status: "gone" };
        }
        const status = resolveLiveStatus(termState.status, loc.paneStatus, loc.tabStatus, loc.agentStatus);
        return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: loc.terminal, status };
      }
      return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: null, status: "gone" };
    }

    // A task that recorded its terminal/tab (even as null: launch failed, or it was never opened) is
    // not matched by name, so a stale tab of an earlier round with the same name never stands in for it.
    if ("terminal" in task || "tabId" in task) {
      return { spaceId: null, tabId: null, terminal: null, status: "gone" };
    }

    // 3. Fallback: Name matching for runs saved before this change
    // Prefer a live terminal over an ended one
    const candidates = [];
    const baseId = (task.id || "").replace(/-r\d+$/, "");

    for (const s of allSpaces) {
      for (const tb of s.tabs ?? []) {
        const nameMatches =
          tb.name === task.tabName ||
          tb.name.startsWith(`${task.id} (`) ||
          (baseId && (tb.name === `${baseId} (${task.preferred_harness})` || tb.name.startsWith(`${baseId} (`)));

        if (nameMatches) {
          const p = allPanes.find((x) => x.tab === tb.id && x.terminal);
          const termAddr = p?.terminal ?? null;
          const termState = inspectTerminal(termAddr);
          const ag = termAddr ? allAgents.find((a) => a.address === termAddr) : null;
          const status = termState.live
            ? resolveLiveStatus(termState.status, p?.status, tb.status, ag?.status)
            : "gone";
          candidates.push({
            spaceId: s.id,
            tabId: tb.id,
            terminal: termAddr,
            live: termState.live,
            status,
          });
        }
      }
    }

    if (candidates.length > 0) {
      const liveCand = candidates.find((c) => c.live);
      if (liveCand) {
        return { spaceId: liveCand.spaceId, tabId: liveCand.tabId, terminal: liveCand.terminal, status: liveCand.status };
      }
      const lastCand = candidates[candidates.length - 1];
      return { spaceId: lastCand.spaceId, tabId: lastCand.tabId, terminal: lastCand.terminal, status: "gone" };
    }

    return { spaceId: null, tabId: null, terminal: null, status: "gone" };
  }

  renderDashboard(t, activeRun) {
    const isPlanning = activeRun.phase === "planning" && !activeRun.dispatched;
    const leaderName = activeRun.leaderTabName || (activeRun.adopt ? "adopted Leader pane" : "Leader");
    const leaderTerm = isLivePhase(activeRun.phase) ? this.leaderTerminalOf(activeRun) : (activeRun.leaderTerminal ?? null);
    const spaceName = spaces().find((s) => s.id === activeRun.spaceId)?.name ?? activeRun.spaceId ?? "?";
    const lastRead = activeRun.lastRead;
    const markerText =
      lastRead?.markerStatus === "dispatched"
        ? `, marker launched${lastRead.markerPlanId ? ` (${lastRead.markerPlanId})` : ""}`
        : lastRead?.markerStatus && lastRead.markerStatus !== "none"
          ? `, marker ${lastRead.markerStatus}`
          : "";
    const readText = lastRead?.at ? `last read ${ago(lastRead.at)} (${lastRead.lines ?? 0} lines${markerText})` : "not read yet";
    const readNotes = [
      lastRead?.at && lastRead.complete === false ? "screen only, Leader working" : null,
      activeRun.dispatchHold?.reason ? `waiting: ${activeRun.dispatchHold.reason}` : lastRead?.skipped ? `waiting: ${lastRead.skipped}` : null,
      activeRun.pendingMarker ? "marker pending" : null,
    ].filter(Boolean);
    const readLine = readNotes.length ? `${readText} · ${readNotes.join(" · ")}` : readText;
    const red = t.ansi1 ?? t.blocked;
    const yellow = t.ansi3 ?? t.working;
    const balanceNote = this.balanceHarnesses
      ? harnessBalanceNote({ tasks: activeRun.tasks ?? [], workers: activeRun.workers ?? [] })
      : null;
    const issue = activeRun.markerIssue;
    const overlaps = Array.isArray(activeRun.scopeOverlaps) ? activeRun.scopeOverlaps : [];
    // Plan-level scalar declarations still get the cross-run advisory.
    const resourcesText = formatResources(activeRun.resources);
    const conflicts = isLivePhase(activeRun.phase) ? resourceConflicts({ run: activeRun, runs: listRuns(store) }) : [];
    const resourceAdvisory = activeRun.tasks?.some((task) => task.needs?.length) ? "" : " Warning only; dispatch is not held.";
    const shortValue = (v) => (v.length > 12 ? `${v.slice(0, 4)}…` : v);
    const conflictText = (c) => `${c.name} ${shortValue(c.value)} (space ${spaces().find((s) => s.id === c.otherSpaceId)?.name ?? c.otherSpaceId ?? "?"})`;
    const notice = (id, color, title, lines) =>
      v_flex()
        .id(id)
        .p(8)
        .gap(3)
        .rounded(7)
        .bg(t.raised)
        .border(1)
        .border_color(color)
        .child(div().text_size(11.5).font_semibold().text_color(color).child(title))
        .children(lines.filter(Boolean).map((line) => div().text_size(10.5).text_color(t.muted).truncate().child(line)));
    const completionCard = isLivePhase(activeRun.phase) ? this.renderCompletionNotice(t, activeRun, notice, red, yellow) : null;
    return v_flex()
      .id("stampede-dashboard")
      .size_full()
      .p(14)
      .gap(10)
      .bg(t.surface)
      .text_size(12.5)
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .child(
            v_flex()
              .gap(2)
              .min_w(0)
              .child(div().text_size(14.5).font_semibold().text_color(t.foreground).child("Stampede Live Coordinator"))
              .child(div().text_size(11).text_color(t.muted).truncate().child(`${activeRun.repoName} · space ${spaceName} · Leader ${activeRun.leader}${leaderTerm ? ` (${leaderTerm})` : ""} · Workers: ${(activeRun.workers ?? []).join(", ")}`))
              .child(div().text_size(10.5).text_color(t.dim).truncate().child(`Run ${activeRun.id} · ${activeRun.phase} · ${readLine}`))
              .when(Boolean(resourcesText), (el) => el.child(div().id("stampede-resources").text_size(10.5).text_color(t.muted).truncate().child(`Resources: ${resourcesText}`))),
          )
          .child(
            div()
              .id("stampede-reconfigure")
              .px(8)
              .py(4)
              .rounded(6)
              .bg(t.raised)
              .text_size(11)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => openOverlay({ mod: "stampede", kind: "dialog", width: 660, height: 580, props: { mode: "setup" } }))
              .child("Configure…"),
          ),
      )
      .when(Boolean(balanceNote), (el) =>
        el.child(div().id("stampede-harness-balance").text_size(11).text_color(yellow).truncate().child(balanceNote)),
      )
      .when(isLivePhase(activeRun.phase) && Boolean(activeRun.diskNotice), (el) =>
        el.child(notice("stampede-disk-notice", activeRun.diskNotice.hold ? red : yellow,
          activeRun.diskNotice.hold ? "Dispatch paused for low disk space" : "Disk space warning",
          activeRun.diskNotice.lines)),
      )
      .when(!isLivePhase(activeRun.phase), (el) =>
        el.child(div().text_size(11.5).text_color(t.muted).child(`This run has ended (${activeRun.phase}). Start a new one from Configure…`)),
      )
      .when(isLivePhase(activeRun.phase) && Boolean(activeRun.leaderLimit), (el) =>
        el.child(
          div()
            .id("stampede-leader-limit")
            .text_size(11.5)
            .font_semibold()
            .text_color(red)
            .truncate()
            .child(`Leader hit usage limit, ${resetText(activeRun.leaderLimit?.resetAt)}`),
        ),
      )
      .when(isLivePhase(activeRun.phase) && Boolean(activeRun.leaderGitAccess), (el) =>
        el.child(notice("stampede-leader-git-access", red, "Leader: git lost file access (Operation not permitted)", [
          `The Herdr terminal holder lost disk access; not the agent's sandbox. For now: hc exec git -C ${activeRun.repo ?? "<repo>"} <command>`,
          "A new tab will not help. To fix it:",
          ...GIT_ACCESS_FIX_STEPS.map((s, i) => `${i + 1}. ${s}`),
        ])),
      )
      .when(isLivePhase(activeRun.phase) && !leaderTerm, (el) =>
        el.child(notice("stampede-leader-missing", red, "Leader not found (ambiguous or closed)", [
          activeRun.leaderTerminal ? `Was ${activeRun.leaderTerminal}; it is no longer live.` : `No unique "${leaderName}" tab in space ${spaceName}.`,
        ])),
      )
      .when(Boolean(completionCard), (el) => el.child(completionCard))
      .when(Boolean(issue), (el) =>
        el.child(notice("stampede-marker-issue", issue?.notify ? red : yellow, issue?.message ?? "", [issue?.detail])),
      )
      .when(conflicts.length > 0, (el) =>
        el.child(notice("stampede-resource-conflict", yellow, `Resource also used by another run: ${conflicts.length ? conflictText(conflicts[0]) : ""}`,
          conflicts.slice(1, 6).map(conflictText)
            .concat([`Shared locks: ${[...new Set(conflicts.map((c) => resourceLockName(c.name, c.value)))].join(", ")}.${resourceAdvisory}`]))),
      )
      .when(overlaps.length > 0, (el) =>
        el.child(notice("stampede-overlaps", yellow, `write_scope overlaps (${overlaps.length}); dispatched anyway`,
          overlaps.slice(0, 6).map((o) => `${o.a} ↔ ${o.b}: ${o.globA} / ${o.globB} (${o.reason})`)
            .concat(overlaps.length > 6 ? [`…and ${overlaps.length - 6} more`] : []))),
      )
      .when(isPlanning, (el) =>
        el.child(
          v_flex()
            .p(12)
            .gap(8)
            .rounded(8)
            .bg(t.raised)
            .border(1)
            .border_color(t.accent)
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900))
                .child(div().font_semibold().text_color(t.foreground).child(`Step 1: Planning with ${leaderName}`)),
            )
            .child(
              div()
                .text_size(11.5)
                .text_color(t.muted)
                .child(`Discuss your task in the "${leaderName}" pane and reply to approve the plan. As soon as ${activeRun.leader} outputs ${activeRun.marker}, Stampede will automatically launch the parallel workers.`),
            ),
        ),
      )
      .when(!isPlanning, (el) =>
        el
          .child(
            v_flex()
              .p(10)
              .gap(4)
              .rounded(8)
              .bg(t.raised)
              .child(div().font_semibold().text_color(t.foreground).child(activeRun.title || "Approved Stampede Plan"))
              .child(
                div()
                  .text_size(11)
                  .text_color(t.muted)
                  .child(
                    activeRun.sameCheckout
                      ? `${activeRun.tasks.length} parallel worker tabs running in ${activeRun.repoName} (disjoint write_scope)`
                      : `${activeRun.tasks.length} parallel worker spaces running in isolated Git worktrees`,
                  ),
              )
              .when(this.relaunchableTasks(activeRun).length > 1, (el) => {
                const count = this.relaunchableTasks(activeRun).length;
                return el.child(
                  h_flex()
                    .gap(8)
                    .items_center()
                    .child(
                      div()
                        .id("stampede-relaunch-all")
                        .px(8)
                        .py(3)
                        .rounded(5)
                        .bg(t.background)
                        .text_size(11)
                        .font_semibold()
                        .text_color(t.foreground)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => this.relaunchAll(activeRun.id, cx))
                        .child(`Relaunch all (${count})`),
                    )
                    .child(div().text_size(10.5).text_color(t.dim).child("Each relaunch reuses the task's worktree.")),
                );
              }),
          )
          .child(
            div()
              .relative()
              .flex_1()
              .min_h(0)
              .child(
                v_flex()
                  .id("stampede-task-list")
                  .size_full()
                  .gap(8)
                  .overflow_y_scroll()
                  .children(
                    (activeRun.tasks ?? []).map((task) => {
                      const live = this.findWorkerLiveStatus(activeRun, task);
                      // A task whose worktree could not be created never got a worker: show it blocked.
                      const st = task.launchError ? "blocked" : (live?.status ?? "unknown");
                      const waitingFor = task.resourceQueue?.waitingFor;
                      const statusText = waitingFor ? `waiting on ${waitingFor}`
                        : task.resourceQueue ? "waiting for resources"
                        : task.resourceStarting && !task.terminal ? "starting…" : st;
                      const relaunchKey = `${activeRun.id}:${task.id}`;
                      const relaunching = this.switching.has(relaunchKey);
                      const relaunchable = isLivePhase(activeRun.phase) && !relaunching && this.canRelaunch(st, task, activeRun);
                      const badgeColor =
                        st === "working"
                          ? t.working
                          : st === "blocked"
                            ? t.blocked
                            : st === "done"
                              ? t.done
                              : t.muted;
                      const openTab = () => {
                        if (live?.spaceId) run("space.select", { id: live.spaceId });
                        if (live?.tabId) run("tab.select", { id: live.tabId });
                      };
                      const trustKey = `${activeRun.id}:${task.id}`;
                      const trust = st === "blocked" ? this.trustCache?.[trustKey] : null;
                      const dlg = trust?.dialog ?? null;
                      const limit = st !== "working" ? (task.limitHit ?? null) : null;
                      const switchedFrom = Array.isArray(task.switchedFrom) ? task.switchedFrom : [];
                      const harnessText = switchedFrom.length
                        ? `${task.preferred_harness} (was ${switchedFrom[switchedFrom.length - 1]})`
                        : task.preferred_harness;
                      // Expanded trust/limit card: buttons handle clicks, so the card itself is not clickable.
                      const expanded = Boolean(dlg) || Boolean(limit);
                      return v_flex()
                        .id(`task-card-${task.id}`)
                        .p(10)
                        .gap(5)
                        .rounded(8)
                        .bg(t.background)
                        .border(1)
                        .border_color(limit ? yellow : st === "blocked" ? t.blocked : t.border)
                        .when(!expanded, (el) =>
                          el
                            .cursor_pointer()
                            .hover((s) => s.bg(t.hover))
                            .on_click(() => openTab()),
                        )
                        .child(
                          h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                              h_flex()
                                .gap(7)
                                .items_center()
                                .when(st === "working", (d) => d.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)))
                                .when(st !== "working", (d) => d.child(div().size(8).rounded(4).bg(badgeColor)))
                                .child(div().font_semibold().text_color(t.foreground).child(`${task.id} · ${harnessText} · ${task.model || "default"}`)),
                            )
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .when(Boolean(live?.terminal), (d) =>
                                  d.child(
                                    div()
                                      .text_size(10.5)
                                      .text_color(t.muted)
                                      .bg(t.raised)
                                      .px(5)
                                      .py(1)
                                      .rounded(4)
                                      .child(live.terminal),
                                  ),
                                )
                                .child(div().text_size(11).text_color(badgeColor).child(relaunching ? "relaunching…" : statusText))
                                .when(relaunchable, (d) =>
                                  d.child(
                                    div()
                                      .id(`task-relaunch-${task.id}`)
                                      .px(7)
                                      .py(2)
                                      .rounded(5)
                                      .bg(t.raised)
                                      .text_size(10.5)
                                      .font_semibold()
                                      .text_color(t.muted)
                                      .cursor_pointer()
                                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                                      .on_click((_e, cx) => {
                                        cx.stop_propagation();
                                        this.relaunchTask(activeRun.id, task.id, cx);
                                      })
                                      .child("Relaunch"),
                                  ),
                                ),
                            ),
                        )
                        .child(div().text_size(12).text_color(t.foreground).truncate().child(task.title))
                        .child(div().text_size(10.5).text_color(t.dim).truncate().child(`scope: ${(task.write_scope ?? []).join(", ")}`))
                        .when(Boolean(task.ticket), (el) =>
                          el.child(div().text_size(10.5).text_color(t.dim).truncate().child(`ticket: ${task.ticket}`)),
                        )
                        .when(Boolean(task.launchError), (el) =>
                          el.child(div().text_size(10.5).text_color(t.blocked).truncate().child(task.launchError)),
                        )
                        .when(Boolean(task.relaunchIssue), (el) =>
                          el.child(div().text_size(10.5).text_color(t.blocked).truncate().child(task.relaunchIssue)),
                        )
                        .when(st !== "working" && Boolean(task.gitAccess), (el) =>
                          el.child(
                            div()
                              .id(`task-git-access-${task.id}`)
                              .text_size(10.5)
                              .text_color(t.blocked)
                              .truncate()
                              .child(`git lost file access${task.gitAccess?.path ? ` (${task.gitAccess.path})` : ""}: use hc exec git for now; to fix, hc server stop + start, then Relaunch all`),
                          ),
                        )
                        .when(Boolean(task.relaunchCount) || Boolean(task.carriedFrom), (el) =>
                          el.child(div().text_size(10.5).text_color(t.dim).truncate().child([
                            task.carriedFrom ? `from round ${task.carriedFrom}` : null,
                            task.relaunchCount ? `relaunched ${task.relaunchCount}× (last ${ago(task.relaunchedAt)})` : null,
                          ].filter(Boolean).join(" · "))),
                        )
                        .when(Boolean(dlg), (el) => el.child(this.renderTrustPanel(t, task, trustKey, trust, openTab)))
                        .when(Boolean(limit), (el) => el.child(this.renderLimitPanel(t, activeRun, task, limit, yellow, openTab)));
                    }),
                  ),
              )
              .child(Scrollbar.vertical("stampede-task-list").absolute().inset_0()),
          )
          .when(!activeRun.sameCheckout && !activeRun.tasks?.some((task) => task.resourceQueue || task.resourceStarting), (d) =>
            d.child(
              div()
                .id("stampede-dash-integrate")
                .py(7)
                .px(12)
                .rounded(7)
                .bg(t.accent)
                .text_size(12)
                .font_semibold()
                .text_color(t.accent_foreground)
                .cursor_pointer()
                .on_click((_e, cx) => this.integrateBranches(activeRun.id, cx))
                .child("Integrate Verified Branches onto stampede/integration"),
            ),
          ),
      )
      .when(Boolean(this.statusMsg), (el) => el.child(div().text_size(11.5).text_color(t.done).child(this.statusMsg)))
      .when(Boolean(this.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.error)));
  }

  /** The run's worker-summary notice for the dashboard, or null when there is nothing to show. */
  renderCompletionNotice(t, activeRun, notice, red, yellow) {
    const n = activeRun.completionNotice;
    if (!n || n.state === "superseded" || n.state === "dismissed") return null;
    if (n.state === "delivered" && n.round !== (activeRun.round || 0)) return null;
    const ids = (list) => (list ?? []).slice(0, 8).join(", ") + ((list ?? []).length > 8 ? ` +${list.length - 8}` : "");
    const roundLine = [
      `Round ${n.round}`,
      n.finished?.length ? `finished: ${ids(n.finished)}` : null,
      n.stopped?.length ? `stopped: ${ids(n.stopped)}` : null,
    ].filter(Boolean).join(" · ");
    if (n.state === "delivered") {
      return div().id("stampede-completion-sent").text_size(10.5).text_color(t.dim).truncate()
        .child(`Leader told the round settled ${ago(n.deliveredAt)} (${roundLine})`);
    }
    const button = (id, label, onClick) =>
      div()
        .id(id)
        .px(7)
        .py(2)
        .rounded(5)
        .bg(t.background)
        .text_size(10.5)
        .font_semibold()
        .text_color(t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => onClick(cx))
        .child(label);
    const actions = () =>
      h_flex()
        .gap(6)
        .child(button("stampede-completion-retry", n.state === "uncertain" ? "Send again" : "Retry", (cx) => this.retryCompletionNotice(activeRun.id, cx)))
        .child(button("stampede-completion-dismiss", "Dismiss", (cx) => this.dismissCompletionNotice(activeRun.id, cx)));
    if (n.state === "failed") {
      return notice("stampede-completion-failed", red, "Leader could not be reached: worker summary not sent", [
        roundLine,
        n.lastIssue ? `${n.attempts ?? 0} tries; last: ${n.lastIssue}` : null,
      ]).child(actions());
    }
    if (n.state === "uncertain") {
      return notice("stampede-completion-uncertain", yellow, "Worker summary may not have reached the Leader", [
        roundLine,
        n.lastIssue,
        "Check the Leader's screen before sending again.",
      ]).child(actions());
    }
    if (n.state === "sending") {
      return notice("stampede-completion-sending", t.accent, "Sending the worker summary to the Leader…", [roundLine]);
    }
    // pending
    const w = n.waiting;
    const retrying = n.nextAt && Date.now() < n.nextAt;
    if (w && w.reachable === false) {
      return notice("stampede-completion-unreachable", red, "Leader cannot be reached for the worker summary", [
        roundLine,
        `${w.reason}${w.since ? ` (since ${ago(w.since)})` : ""}`,
      ]);
    }
    return notice("stampede-completion-waiting", yellow, "Workers settled; summary waiting for the Leader", [
      roundLine,
      w ? `${w.reason}${w.since ? ` (since ${ago(w.since)})` : ""}` : retrying ? `Not delivered (${n.lastIssue ?? "refused"}); retry ${n.attempts + 1}/${MAX_SEND_ATTEMPTS} soon` : "Sending when the Leader is idle.",
    ]);
  }

  renderTrustPanel(t, task, trustKey, trust, openTab) {
    const dlg = trust.dialog;
    const canAccept = Array.isArray(dlg.acceptKeys) && dlg.acceptKeys.length > 0;
    const button = (id, label, primary, onClick) =>
      div()
        .id(`${id}-${task.id}`)
        .px(9)
        .py(4)
        .rounded(5)
        .bg(primary ? t.accent : t.raised)
        .text_size(11)
        .font_semibold()
        .text_color(primary ? t.accent_foreground : t.muted)
        .cursor_pointer()
        .hover((s) => (primary ? s.bg(t.solid).text_color(t.solid_foreground) : s.bg(t.hover).text_color(t.foreground)))
        .on_click(onClick)
        .child(label);
    return v_flex()
      .p(8)
      .gap(4)
      .rounded(6)
      .bg(t.raised)
      .child(div().text_size(11).font_semibold().text_color(t.blocked).child("Waiting for folder trust"))
      .when(Boolean(trust.folder), (el) => el.child(div().text_size(11).text_color(t.foreground).truncate().child(trust.folder)))
      .children((trust.excerpt ?? []).map((line) => div().text_size(10.5).text_color(t.muted).truncate().child(line)))
      .when(!canAccept, (el) => el.child(div().text_size(11).text_color(t.foreground).child("Needs your choice in the tab")))
      .child(
        h_flex()
          .gap(6)
          .when(canAccept, (el) =>
            el
              .child(button("trust-accept", "Trust and continue", true, (_e, cx) => this.sendTrustKeys(trustKey, trust.terminal, dlg.acceptKeys, cx)))
              .child(button("trust-quit", "Quit", false, (_e, cx) => this.sendTrustKeys(trustKey, trust.terminal, ["esc"], cx))),
          )
          .child(button("trust-open", "Open tab", false, () => openTab())),
      );
  }

  renderLimitPanel(t, activeRun, task, limit, yellow, openTab) {
    const key = `${activeRun.id}:${task.id}`;
    const switching = this.switching.has(key);
    const auto = (shared(SETUP_KEY) ?? {}).autoFailover === true;
    const pick = this.failoverTarget(activeRun, task);
    const button = (id, label, primary, onClick) =>
      div()
        .id(`${id}-${task.id}`)
        .px(9)
        .py(4)
        .rounded(5)
        .bg(primary ? t.accent : t.raised)
        .text_size(11)
        .font_semibold()
        .text_color(primary ? t.accent_foreground : t.muted)
        .cursor_pointer()
        .hover((s) => (primary ? s.bg(t.solid).text_color(t.solid_foreground) : s.bg(t.hover).text_color(t.foreground)))
        .on_click(onClick)
        .child(label);
    const status = switching
      ? `Switching to ${pick.target ?? "fallback"}…`
      : pick.target
        ? auto
          ? `Auto-failover will switch to ${pick.target}`
          : null
        : pick.reason;
    return v_flex()
      .p(8)
      .gap(4)
      .rounded(6)
      .bg(t.raised)
      .child(div().text_size(11).font_semibold().text_color(yellow).truncate().child(`usage limit: ${limit.harness}, ${resetText(limit.resetAt)}`))
      .when(Boolean(limit.line), (el) => el.child(div().text_size(10.5).text_color(t.muted).truncate().child(limit.line)))
      .when(Boolean(status), (el) => el.child(div().text_size(11).text_color(t.foreground).truncate().child(status)))
      .when(Boolean(task.failoverIssue) && task.failoverIssue !== pick.reason, (el) =>
        el.child(div().text_size(10.5).text_color(t.blocked).truncate().child(task.failoverIssue)),
      )
      .child(
        h_flex()
          .gap(6)
          .when(Boolean(pick.target) && !auto && !switching, (el) =>
            el.child(button("limit-switch", `Switch to ${pick.target}`, true, (_e, cx) => this.failoverTask(activeRun.id, task.id, cx))),
          )
          .child(button("limit-open", "Open tab", false, () => openTab())),
      );
  }

  renderAgentRow(t, a) {
    const isLeader = this.leader === a.key;
    const isWorker = this.workers.includes(a.key);
    const iconEl = a.icon
      ? a.tint
        ? svg(a.icon).size(15).text_color(t.foreground)
        : image(a.icon).size(15)
      : div().w(15).child("•");

    return h_flex()
      .id(`ag-${a.key}`)
      .h(36)
      .px(10)
      .gap(10)
      .rounded(7)
      .items_center()
      .bg(t.surface)
      .border(1)
      .border_color(isLeader || isWorker ? t.accent : t.border)
      .child(iconEl)
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .child(div().text_size(12.8).text_color(a.installed ? t.foreground : t.dim).truncate().child(a.name))
          .child(div().text_size(10.5).text_color(t.dim).child(a.installed ? `${a.key} · installed` : `${a.key} · not found`)),
      )
      .when(a.installed && isWorker, (el) => {
        const model = this.defaultModels[normalizeHarnessKind(a.key)] ?? null;
        return el.child(
          div()
            .id(`model-${a.key}`)
            .px(7)
            .py(3)
            .rounded(5)
            .bg(t.raised)
            .text_size(10.5)
            .text_color(model ? t.foreground : t.dim)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.cycleDefaultModel(a.key, cx))
            .child(model ?? "(default)"),
        );
      })
      .when(a.installed, (el) =>
        el
          .child(
            div()
              .id(`signin-${a.key}`)
              .px(8)
              .py(3)
              .rounded(5)
              .bg(t.raised)
              .text_size(11)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.signInHarness(a, cx))
              .child("Sign in / Open"),
          )
          .child(
            div()
              .id(`lead-${a.key}`)
              .px(8)
              .py(3)
              .rounded(5)
              .bg(isLeader ? t.accent : t.raised)
              .text_size(11)
              .font_semibold()
              .text_color(isLeader ? t.accent_foreground : t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(isLeader ? t.accent : t.hover))
              .on_click((_e, cx) => this.selectLeader(a.key, cx))
              .child(isLeader ? "★ Leader" : "Leader"),
          )
          .child(
            div()
              .id(`work-${a.key}`)
              .px(8)
              .py(3)
              .rounded(5)
              .bg(isWorker ? t.solid : t.raised)
              .text_size(11)
              .font_semibold()
              .text_color(isWorker ? t.solid_foreground : t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(isWorker ? t.solid : t.hover))
              .on_click((_e, cx) => this.toggleWorker(a.key, cx))
              .child(isWorker ? "✓ Worker" : "+ Worker"),
          ),
      );
  }

  /** Inline confirm in the start dialog when this space already has a planning/running run. */
  renderReplaceConfirm(t) {
    const pending = this.pendingStart;
    const c = pending?.conflict ?? {};
    const n = (c.tasks ?? []).length;
    const button = (id, label, primary, onClick) =>
      div()
        .id(id)
        .px(10)
        .py(4)
        .rounded(5)
        .bg(primary ? t.accent : t.surface)
        .text_size(11.5)
        .font_semibold()
        .text_color(primary ? t.accent_foreground : t.muted)
        .cursor_pointer()
        .hover((s) => (primary ? s.bg(t.solid).text_color(t.solid_foreground) : s.bg(t.hover).text_color(t.foreground)))
        .on_click(onClick)
        .child(label);
    return h_flex()
      .id("stampede-replace-confirm")
      .p(10)
      .gap(10)
      .rounded(7)
      .bg(t.raised)
      .border(1)
      .border_color(t.ansi3 ?? t.working)
      .items_center()
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Replace the run in this space?"))
          .child(
            div()
              .text_size(11)
              .text_color(t.muted)
              .truncate()
              .child(`It is ${c.phase ?? "active"} with ${n} task${n === 1 ? "" : "s"} (run ${c.id ?? "?"}, ${c.repoName ?? "repo"}). Other spaces are not touched.`),
          ),
      )
      .child(button("stampede-replace-cancel", "Cancel", false, (_e, cx) => this.cancelReplace(cx)))
      .child(button("stampede-replace-ok", "Replace", true, (_e, cx) => this.confirmReplace(cx)));
  }

  render() {
    const t = theme();
    const activeRun = props()?.mode === "dashboard" ? this.dashboardRun() : null;
    if (activeRun) {
      return this.renderDashboard(t, activeRun);
    }

    const installed = this.agents.filter((a) => a.installed);
    const uninstalled = this.agents.filter((a) => !a.installed).slice(0, 4);
    const shownAgents = [...installed, ...uninstalled];
    const liveRun = this.liveRunHere();

    return v_flex()
      .id("stampede-root")
      .track_focus(this.handle)
      .on_key_down((e) => {
        if (e.key === "escape" && props()?.overlay) closeOverlay(props().overlay);
      })
      .size_full()
      .p(18)
      .gap(12)
      .bg(t.popover)
      .text_size(13)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            v_flex()
              .gap(2)
              .child(div().text_size(16).font_semibold().text_color(t.foreground).child("Stampede — Multi-Harness Coordinator"))
              .child(
                div()
                  .text_size(11.5)
                  .text_color(t.muted)
                  .child(
                    this.repo
                      ? `Repository: ${this.repo.name} (${this.repo.main})`
                      : "Sign into your harnesses, pick a Leader & Worker pool, and start a coordinated stampede.",
                  ),
              )
              .when(Boolean(this.leaderFolder), (el) =>
                el.child(div().text_size(11).text_color(t.muted).truncate().child(`Leader opens in: ${this.leaderFolder}`)),
              )
              .when(Boolean(this.leaderFolder) && !this.repo, (el) =>
                el.child(
                  div()
                    .id("stampede-not-repo")
                    .text_size(11)
                    .text_color(t.ansi3 ?? t.working)
                    .child(`${this.leaderFolder} is not a git repository. Workers will not start until the plan sets "repo".`),
                ),
              ),
          )
          .when(Boolean(props()?.overlay), (el) =>
            el.child(
              div()
                .id("stampede-close")
                .px(8)
                .py(4)
                .rounded(5)
                .text_size(11)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click(() => closeOverlay(props().overlay))
                .child("Esc"),
            ),
          ),
      )
      .when(Boolean(liveRun), (el) =>
        el.child(
          h_flex()
            .px(10)
            .py(7)
            .gap(8)
            .rounded(7)
            .bg(t.raised)
            .items_center()
            .justify_between()
            .child(
              div()
                .text_size(12)
                .text_color(t.foreground)
                .truncate()
                .child(`Live run ${liveRun?.id ?? ""} (${liveRun?.phase ?? ""}) in this space`),
            )
            .child(
              div()
                .id("stampede-show-dashboard")
                .px(10)
                .py(4)
                .rounded(5)
                .bg(t.accent)
                .text_size(11.5)
                .font_semibold()
                .text_color(t.accent_foreground)
                .cursor_pointer()
                .on_click((_e, cx) => this.showDashboard(cx))
                .child(SHOW_DASHBOARD_LABEL),
            ),
        ),
      )
      .child(
        h_flex()
          .px(10)
          .py(7)
          .rounded(7)
          .bg(t.raised)
          .justify_between()
          .items_center()
          .child(
            div()
              .text_size(12)
              .text_color(t.foreground)
              .child(`Leader: ${this.leader}   ·   Parallel Workers: ${this.workers.join(", ")}`),
          )
          .child(
            h_flex()
              .gap(6)
              .child(
                div()
                  .id("iso-wt")
                  .px(7)
                  .py(2)
                  .rounded(5)
                  .bg(this.isolation === "worktrees" ? t.accent : t.surface)
                  .text_size(10.5)
                  .text_color(this.isolation === "worktrees" ? t.accent_foreground : t.muted)
                  .cursor_pointer()
                  .on_click((_e, cx) => this.toggleIsolation("worktrees", cx))
                  .child("Worktrees"),
              )
              .child(
                div()
                  .id("iso-tabs")
                  .px(7)
                  .py(2)
                  .rounded(5)
                  .bg(this.isolation === "tabs" ? t.accent : t.surface)
                  .text_size(10.5)
                  .text_color(this.isolation === "tabs" ? t.accent_foreground : t.muted)
                  .cursor_pointer()
                  .on_click((_e, cx) => this.toggleIsolation("tabs", cx))
                  .child("Same-Checkout Tabs"),
              ),
          ),
      )
      .child(
        h_flex()
          .id("auto-trust-toggle")
          .px(10)
          .py(6)
          .gap(8)
          .rounded(7)
          .bg(t.raised)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleAutoTrust(cx))
          .child(
            div()
              .px(6)
              .py(1)
              .rounded(4)
              .text_size(10.5)
              .font_semibold()
              .bg(this.autoTrustWorktrees ? t.accent : t.surface)
              .text_color(this.autoTrustWorktrees ? t.accent_foreground : t.muted)
              .child(this.autoTrustWorktrees ? "On" : "Off"),
          )
          .child(div().text_size(12).text_color(t.foreground).child("Auto-trust Stampede worktrees"))
          .child(div().text_size(10.5).text_color(t.dim).truncate().child("accepts folder trust only for Stampede worktrees, max 2 per task")),
      )
      .child(
        h_flex()
          .id("auto-failover-toggle")
          .px(10)
          .py(6)
          .gap(8)
          .rounded(7)
          .bg(t.raised)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleAutoFailover(cx))
          .child(
            div()
              .px(6)
              .py(1)
              .rounded(4)
              .text_size(10.5)
              .font_semibold()
              .bg(this.autoFailover ? t.accent : t.surface)
              .text_color(this.autoFailover ? t.accent_foreground : t.muted)
              .child(this.autoFailover ? "On" : "Off"),
          )
          .child(div().text_size(12).text_color(t.foreground).child("Auto-failover on usage limits"))
          .child(div().text_size(10.5).text_color(t.dim).truncate().child("switches a limited worker to its fallback harness, max 2 per task; off = Switch button")),
      )
      .child(
        h_flex()
          .id("balance-harnesses-toggle")
          .px(10)
          .py(6)
          .gap(8)
          .rounded(7)
          .bg(t.raised)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleBalanceHarnesses(cx))
          .child(
            div()
              .px(6)
              .py(1)
              .rounded(4)
              .text_size(10.5)
              .font_semibold()
              .bg(this.balanceHarnesses ? t.accent : t.surface)
              .text_color(this.balanceHarnesses ? t.accent_foreground : t.muted)
              .child(this.balanceHarnesses ? "On" : "Off"),
          )
          .child(div().text_size(12).text_color(t.foreground).child("Balance harnesses"))
          .child(div().text_size(10.5).text_color(t.dim).truncate().child("shows a note when one harness gets most tasks; never reassigns")),
      )
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .child(
            v_flex()
              .id("stampede-agents")
              .size_full()
              .gap(6)
              .overflow_y_scroll()
              .children(shownAgents.map((a) => this.renderAgentRow(t, a)))
              .when(this.loadingAgents, (el) => el.child(div().p(10).text_color(t.dim).child("Detecting installed harnesses…"))),
          )
          .child(Scrollbar.vertical("stampede-agents").absolute().inset_0()),
      )
      .child(
        Input.new(this.goalInput)
          .h(34)
          .px(10)
          .items_center()
          .rounded(7)
          .border(1)
          .border_color(t.input)
          .bg(t.background)
          .text_color(t.foreground),
      )
      .when(Boolean(this.statusMsg), (el) => el.child(div().text_size(11.5).text_color(t.done).child(this.statusMsg)))
      .when(Boolean(this.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.error)))
      .when(Boolean(this.pendingStart), (el) => el.child(this.renderReplaceConfirm(t)))
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .gap(8)
          .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate().child("Opens Leader tab + live Stampede dashboard on the right"))
          .child(
            div()
              .id("stampede-adopt")
              .px(10)
              .py(7)
              .rounded(7)
              .bg(t.raised)
              .text_size(12)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.adoptCurrentPane(cx))
              .child("Adopt current pane as Leader"),
          )
          .child(
            div()
              .id("stampede-start")
              .px(14)
              .py(7)
              .rounded(7)
              .bg(t.accent)
              .text_size(12.8)
              .font_semibold()
              .text_color(t.accent_foreground)
              .cursor_pointer()
              .hover((s) => s.bg(t.solid).text_color(t.solid_foreground))
              .on_click((_e, cx) => this.startStampede(cx))
              .child("Start Coordinated Stampede →"),
          ),
      );
  }
}
