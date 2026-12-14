const EXAMPLE_PLAN_ID = "EXAMPLE";
const WRAP_BORDER = /[│┃▏▕┆╎]/;

function isAbsolute(value) { return value.startsWith("/"); }
function normalizePosix(value) {
  const absolute = isAbsolute(value), parts = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts.at(-1) !== "..") parts.pop();
      else if (!absolute) parts.push(part);
    } else parts.push(part);
  }
  const joined = `${absolute ? "/" : ""}${parts.join("/")}`;
  return joined || (absolute ? "/" : ".");
}
function joinPosix(...parts) { return normalizePosix(parts.filter(Boolean).join("/")); }
function resolvePosix(base, value) { return normalizePosix(isAbsolute(value) ? value : `${base}/${value}`); }

function parseBalancedJson(slice) {
  let depth = 0, inString = false, escaped = false;
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try { return JSON.parse(slice.slice(0, i + 1)); } catch { return null; }
    }
  }
  return null;
}

function jsonStringState(s) {
  let inString = false, escaped = false, openAt = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') { inString = true; openAt = i; }
  }
  return { inString, openAt, escaped };
}

/** Strips the TUI gutters/bullets a wrapped line can start or end with. */
function stripGutters(line) {
  return line.replace(/^[\s│┃▏▕┆╎•*>]+/g, "").replace(/[\s│┃▏▕┆╎]+$/g, "");
}
const PATH_CONTINUATION = /^[A-Za-z0-9._~/@+-]+$/;
const MAX_REF_CONTINUATIONS = 3;

/**
 * Candidates for an `@path` ref that a narrow pane may have wrapped: the first-line ref joined with
 * up to 3 following lines, longest first; the plain first-line ref is last. A following line joins
 * only when it is a single path-character token (after gutters); joining stops at the first that is not.
 */
function wrappedRefCandidates(ref, restOfFirstLine, followingLines) {
  const refs = [ref];
  if (/\S/.test(restOfFirstLine.replace(/[│┃▏▕┆╎]/g, ""))) return refs;
  let joined = ref;
  for (const line of followingLines.slice(0, MAX_REF_CONTINUATIONS)) {
    const part = stripGutters(line);
    if (!PATH_CONTINUATION.test(part)) break;
    joined += part;
    refs.unshift(joined);
  }
  return refs;
}

function smartJoinWrappedJson(fromBrace) {
  const lines = fromBrace.split(/\r?\n/).map(stripGutters);
  let out = "";
  for (const part of lines) {
    if (!part) continue;
    if (!out) { out = part; continue; }
    const prev = out.at(-1), next = part[0], state = jsonStringState(out);
    if (state.inString) {
      const afterOpen = out.slice(state.openAt + 1);
      out += afterOpen.includes(" ") && !state.escaped && next !== '"' ? ` ${part}` : part;
      continue;
    }
    const lastQuote = out.lastIndexOf('"');
    const inSpacedProse = (lastQuote >= 0 ? out.slice(lastQuote + 1) : "").includes(" ");
    const structural = ["{", "[", ",", ":", '"'].includes(prev) || ["}", "]", ",", ":", '"'].includes(next);
    out += !structural && inSpacedProse ? ` ${part}` : part;
  }
  return out;
}

function stripWrapsInStrings(src) {
  let out = "", inString = false, escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\r" || ch === "\n") {
      out = out.replace(/\s*[│┃▏▕┆╎]+\s*$/, "");
      if (inString) {
        while (i + 1 < src.length && (/\s/.test(src[i + 1]) || WRAP_BORDER.test(src[i + 1]))) i++;
        continue;
      }
      out += "\n";
      while (i + 1 < src.length && /[\s│┃▏▕┆╎•*>]/.test(src[i + 1])) i++;
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

function isExamplePlan(plan) {
  return typeof plan?.planId === "string" && plan.planId.trim().toUpperCase() === EXAMPLE_PLAN_ID;
}

export function extractPlanMarker(text, prefix) {
  if (!text || !prefix) return { status: "none" };
  let searchFrom = text.length, sawPrefix = false, lastPrefix = -1;
  while (searchFrom > 0) {
    const idx = text.lastIndexOf(prefix, searchFrom - 1);
    if (idx === -1) break;
    if (!sawPrefix) lastPrefix = idx;
    sawPrefix = true; searchFrom = idx;
    const after = text.slice(idx + prefix.length);
    const afterLines = after.split(/\r?\n/);
    const firstLine = afterLines[0] ?? "";
    if (/^\s*`<|^\s*<single-line/i.test(firstLine)) continue;
    // A long @path can be wrapped whole onto the next line, leaving nothing after the token.
    let refLine = firstLine, refAt = 0;
    if (!stripGutters(firstLine)) {
      const next = afterLines.findIndex((line, i) => i > 0 && stripGutters(line));
      if (next > 0 && stripGutters(afterLines[next]).startsWith("@")) { refLine = stripGutters(afterLines[next]); refAt = next; }
    }
    const file = refLine.match(/^\s*@([^\s]+)/);
    if (file) {
      const refs = wrappedRefCandidates(file[1], refLine.slice(file[0].length), afterLines.slice(refAt + 1));
      return { status: "file", ref: file[1], refs };
    }
    const brace = after.indexOf("{");
    if (brace === -1) continue;
    const fromBrace = after.slice(brace);
    const parsed = parseBalancedJson(fromBrace) ?? parseBalancedJson(smartJoinWrappedJson(fromBrace)) ?? parseBalancedJson(stripWrapsInStrings(fromBrace));
    if (parsed && !isExamplePlan(parsed)) return { status: "ok", plan: parsed };
  }
  if (!sawPrefix) return { status: "none" };
  const at = lastPrefix + prefix.length;
  return { status: "unreadable", snippet: text.slice(at, at + 120) };
}

/**
 * Normalize a file-handoff ref from the screen (strips quotes/backticks and trailing punctuation).
 * Returns null for the prompt's own placeholder (`@.stampede/plan-<planId>.json`).
 */
export function cleanPlanRef(ref) {
  const r = String(ref ?? "").replace(/^[`'"]+/, "").replace(/[`'".,;:)\]]+$/, "");
  if (!r || /[<>]/.test(r)) return null;
  return r;
}

/**
 * A stable identity for a marker, known before any file is read: `file:<cleaned first-line ref>` for
 * an @path marker, `inline:<FNV-1a of the whitespace-collapsed JSON>` for an inline one. null when
 * there is nothing to identify (no marker, placeholder ref, unreadable inline text).
 */
export function markerIdentity(found) {
  if (!found) return null;
  if (found.status === "file") {
    const ref = cleanPlanRef(found.ref);
    return ref ? `file:${ref}` : null;
  }
  if (found.status === "ok" && found.plan && typeof found.plan === "object") {
    return `inline:${markerKey(JSON.stringify(found.plan).replace(/\s+/g, " ").trim())}`;
  }
  return null;
}

export const MAX_DISPATCHED_MARKERS = 50;

/** The dispatchedMarkers entry for `id`, or null. */
export function findDispatchedMarker(list, id) {
  if (!id || !Array.isArray(list)) return null;
  return list.find((m) => m && m.id === id) ?? null;
}

/** `list` with `{ id, planId, at }` added for each new id, keeping the last MAX_DISPATCHED_MARKERS. */
export function addDispatchedMarkers(list, ids, planId, at = Date.now()) {
  const out = Array.isArray(list) ? list.filter((m) => m && typeof m.id === "string") : [];
  for (const id of ids ?? []) {
    if (!id || out.some((m) => m.id === id)) continue;
    out.push({ id, planId: planId ?? null, at });
  }
  return out.slice(-MAX_DISPATCHED_MARKERS);
}

function trimSlash(p) { return typeof p === "string" && p.trim() ? (normalizePosix(p.trim()).replace(/\/+$/, "") || "/") : null; }

/**
 * Where a relative `@path` is looked up, in order: the Leader's live folder, then the run's repo.
 * Each base is `{ repo, onlyHerdr }` for resolvePlanFile. A Leader folder that is the user's home
 * (or above it, e.g. "/") only serves paths inside ~/.herdr (onlyHerdr), never arbitrary files there.
 * Duplicates are dropped; a missing Leader folder leaves only the run's repo.
 */
export function planRefBases({ ref, leaderCwd, runRepo, userHome } = {}) {
  const bases = [];
  const home = trimSlash(userHome);
  const cwd = trimSlash(leaderCwd);
  const repo = trimSlash(runRepo);
  const add = (base, onlyHerdr) => {
    if (!base || bases.some((b) => b.repo === base && b.onlyHerdr === onlyHerdr)) return;
    bases.push({ repo: base, onlyHerdr });
  };
  if (cwd) {
    const atOrAboveHome = home && (cwd === home || cwd === "/" || home.startsWith(`${cwd}/`));
    add(cwd, Boolean(atOrAboveHome));
  }
  add(repo, false);
  void ref; // absolute and relative refs use the same bases; resolvePlanFile applies them.
  return bases;
}

export async function resolvePlanFile(ref, { repo, home, readFile, realpath, onlyHerdr = false }) {
  try {
    if (typeof ref !== "string" || !ref || ref.split("/").includes("..")) throw new Error("Invalid plan path");
    const repoReal = await realpath(repo);
    const homeHerdrReal = await realpath(joinPosix(home, ".herdr"));
    const candidate = resolvePosix(repo, ref);
    const resolved = await realpath(candidate);
    const inside = (base) => resolved === base || resolved.startsWith(`${base === "/" ? "" : base}/`);
    if (onlyHerdr ? !inside(homeHerdrReal) : !inside(repoReal) && !inside(homeHerdrReal)) {
      throw new Error(onlyHerdr ? `Plan path is outside ~/.herdr (relative to ${repo})` : "Plan path is outside the repository and ~/.herdr");
    }
    const content = await readFile(resolved, "utf8");
    const plan = JSON.parse(String(content));
    if (!plan || typeof plan !== "object" || isExamplePlan(plan)) throw new Error("Invalid or reserved example plan");
    return { ok: true, plan, path: resolved, hash: markerKey(String(content)) };
  } catch (error) { return { ok: false, error: error?.message ?? String(error) }; }
}

export function markerKey(textOrRef) {
  let hash = 0x811c9dc5;
  const value = String(textOrRef ?? "");
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * The plan-file snapshot rule: a file marker's content hash is taken when the marker is first resolved,
 * and a later read with a different hash must not be dispatched. { ok: true } when there is no snapshot
 * yet, no current hash (inline markers), or the hashes match; { ok: false, changed: true } otherwise.
 */
export function planSnapshotCheck({ snapshotHash, currentHash } = {}) {
  if (!snapshotHash || !currentHash || snapshotHash === currentHash) return { ok: true, changed: false };
  return { ok: false, changed: true };
}

/** Issue kinds that stay visible after their marker scrolls off, until another marker or a dispatch. */
export const STICKY_MARKER_ISSUES = Object.freeze(["unreadable", "dropped", "changed"]);

/**
 * The run's markerIssue after a Leader read.
 * - `dispatched`: a dispatch succeeded -> null.
 * - `outcome.issue`: the read reported a (new or repeated) issue -> that issue.
 * - previous "repo" refusal: kept while the read still shows that plan (`outcome.plan`, same planId).
 * - previous "unreadable"/"dropped"/"changed": kept while no marker is on screen, or while the same
 *   marker (`markerKey`) is still shown and still has no dispatchable plan; cleared by a different
 *   marker or by the same marker becoming readable (`outcome.plan`).
 * - anything else -> null.
 */
export function nextMarkerIssue({ previous = null, outcome = {}, markerOnScreen = false, markerKey: key = null, dispatched = false } = {}) {
  if (dispatched) return null;
  if (outcome?.issue) return outcome.issue;
  if (!previous) return null;
  if (previous.kind === "repo") return outcome?.plan && previous.planId === outcome.planId ? previous : null;
  if (STICKY_MARKER_ISSUES.includes(previous.kind)) {
    if (!markerOnScreen) return previous;
    if (previous.markerKey && key === previous.markerKey && !outcome?.plan) return previous;
    return null;
  }
  return null;
}

/** How many times `prefix` occurs in `text` (a re-posted marker adds one; scrolling removes). */
export function countMarkers(text, prefix) {
  if (!text || !prefix) return 0;
  let n = 0;
  for (let i = text.indexOf(prefix); i !== -1; i = text.indexOf(prefix, i + prefix.length)) n++;
  return n;
}

/**
 * Whether the marker behind a "changed" issue was printed again. `seenCount` is the number of markers
 * on a full (idle) screen when the issue was set or last checked (null: not known yet). A busy
 * Leader's read is only the visible screen, so it neither counts as a re-post nor updates the count.
 * Returns { reposted, seenCount } with the count to store (it only goes down, as lines scroll off).
 */
export function markerReposted({ seenCount = null, count, leaderBusy = false } = {}) {
  if (leaderBusy || !Number.isFinite(count)) return { reposted: false, seenCount };
  if (!Number.isFinite(seenCount)) return { reposted: false, seenCount: count };
  if (count > seenCount) return { reposted: true, seenCount: count };
  return { reposted: false, seenCount: Math.min(seenCount, count) };
}

/** "a" or "a +2" for a list of task ids. */
function taskListLabel(ids) {
  return ids.length > 1 ? `${ids[0]} +${ids.length - 1}` : (ids[0] ?? "a worker");
}

/**
 * May a plan be dispatched while other workers are still running? `runningTasks` are the tasks whose
 * worker is working ({ id, write_scope }); `isolation` is the plan's resolved isolation.
 * Returns { ok: true } or { ok: false, code, reason, tasks } where code is "working" (not concurrent;
 * reason "<task> working"), "worktrees" (concurrent needs worktree isolation) or "overlap" (a write
 * scope overlaps a running task's).
 */
export function concurrentDispatchCheck({ plan, isolation, runningTasks } = {}) {
  const running = (runningTasks ?? []).filter((t) => t && t.id);
  if (!running.length) return { ok: true, reason: null };
  const ids = running.map((t) => t.id);
  if (plan?.concurrent !== true) return { ok: false, code: "working", reason: `${taskListLabel(ids)} working`, tasks: ids };
  if (isolation !== "worktrees") return { ok: false, code: "worktrees", reason: "concurrent needs worktrees", tasks: ids };
  const hit = new Set();
  for (const task of plan.tasks ?? []) {
    for (const r of running) {
      const a = { id: "new", write_scope: Array.isArray(task?.write_scope) ? task.write_scope : ["**"] };
      const b = { id: r.id, write_scope: Array.isArray(r.write_scope) ? r.write_scope : ["**"] };
      if (findScopeOverlaps([a, b]).length) hit.add(r.id);
    }
  }
  if (hit.size) {
    const list = [...hit];
    return { ok: false, code: "overlap", reason: `write scope overlaps ${taskListLabel(list)}`, tasks: list };
  }
  return { ok: true, reason: null };
}

export function legacyIsolationGuess(plan) {
  return (plan?.tasks ?? []).some((t) => /in this same checkout|do not commit/i.test(String(t.request ?? ""))) ? "tabs" : "worktrees";
}
export function resolveIsolation(run, plan) {
  return ["tabs", "worktrees"].includes(plan?.isolation) ? plan.isolation : (["tabs", "worktrees"].includes(run?.isolation) ? run.isolation : "worktrees");
}

export const WORKER_PLACEMENTS = Object.freeze(["tabs", "spaces"]);
/** Plan "workerPlacement": absent means "tabs"; anything else unknown is a plan issue. */
export function normalizeWorkerPlacement(value) {
  if (value === undefined || value === null) return { ok: true, placement: "tabs" };
  if (typeof value === "string" && WORKER_PLACEMENTS.includes(value)) return { ok: true, placement: value };
  return { ok: false, error: `workerPlacement "${String(value)}" must be "tabs" or "spaces".` };
}
/** A task's stored placement; tasks launched before the field existed opened in their own space. */
export function taskWorkerPlacement(task) {
  return WORKER_PLACEMENTS.includes(task?.workerPlacement) ? task.workerPlacement : "spaces";
}
/**
 * Where a worker opens: { kind: "tab", space } (a tab in that space) or { kind: "space", space: null }
 * (a new space). Same-checkout ("tabs" isolation) workers open as tabs in the task's space when it is
 * alive, else the run's. Worktree workers placed as "tabs" use the run's space when alive, else the
 * task's old space, else a new space; "spaces" reuse the task's old space when alive, else a new one.
 */
export function workerLaunchTarget({ isolation, placement, runSpace = null, taskSpace = null, runSpaceAlive = false, taskSpaceAlive = false } = {}) {
  const taskOk = Boolean(taskSpaceAlive) && taskSpace != null;
  const runOk = Boolean(runSpaceAlive) && runSpace != null;
  if (isolation === "tabs") return { kind: "tab", space: taskOk ? taskSpace : runSpace };
  if (placement !== "spaces" && runOk) return { kind: "tab", space: runSpace };
  if (taskOk) return { kind: "tab", space: taskSpace };
  return { kind: "space", space: null };
}

function globRegex(glob) {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === "*") { if (glob[i + 1] === "*") { i++; out += ".*"; } else out += "[^/]*"; }
    else if (glob[i] === "?") out += "[^/]";
    else out += glob[i].replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  return new RegExp(out + "$");
}
function matches(glob, file) { return globRegex(glob).test(file); }
function overlaps(a, b) {
  if (a === b) return "identical glob";
  const literalPrefix = (g) => g.split(/[*?]/, 1)[0];
  const ap = literalPrefix(a), bp = literalPrefix(b);
  if (!/[*?]/.test(a) && matches(b, a)) return "same file";
  if (!/[*?]/.test(b) && matches(a, b)) return "same file";
  if (ap && matches(b, ap.replace(/\/$/, "")) || bp && matches(a, bp.replace(/\/$/, ""))) return "glob matches other's literal prefix";
  const aPrefix = ap.replace(/\/$/, ""), bPrefix = bp.replace(/\/$/, "");
  if (aPrefix && bPrefix && (bPrefix.startsWith(`${aPrefix}/`) || aPrefix.startsWith(`${bPrefix}/`))) return "glob matches other's literal prefix";
  return null;
}
export function findScopeOverlaps(tasks) {
  const result = [];
  for (let i = 0; i < (tasks ?? []).length; i++) for (let j = i + 1; j < tasks.length; j++) {
    for (const globA of tasks[i].write_scope ?? []) for (const globB of tasks[j].write_scope ?? []) {
      const reason = overlaps(globA, globB);
      if (reason) result.push({ a: tasks[i].id, b: tasks[j].id, globA, globB, reason });
    }
  }
  return result;
}

export const HARNESS_ALIASES = Object.freeze({
  antigravity: "agy",
});

export function normalizeHarnessKind(name) {
  if (typeof name !== "string") return "";
  const k = name.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, k) ? HARNESS_ALIASES[k] : k;
}

const MODEL_NAME_RE = /^[A-Za-z0-9._:/-]{1,80}$/;

export function isValidModelName(s) {
  return typeof s === "string" && MODEL_NAME_RE.test(s);
}

/** Effort args; only codex takes them (`-c model_reasoning_effort=<effort>`), other harnesses get none. */
export function effortArgsFor(harness, effort) {
  if (normalizeHarnessKind(harness) !== "codex" || typeof effort !== "string") return [];
  const eff = effort.trim().toLowerCase();
  return eff === "low" || eff === "medium" || eff === "high" ? ["-c", `model_reasoning_effort=${eff}`] : [];
}

export function modelArgsFor(harness, model, effort) {
  if (typeof model !== "string") return { args: [] };
  const m = model.trim();
  if (!m || !isValidModelName(m)) return { args: [] };

  const norm = normalizeHarnessKind(harness);
  if (norm === "claude") {
    return { args: ["--model", m] };
  }
  if (norm === "codex") {
    return { args: ["-m", m, ...effortArgsFor(norm, effort)] };
  }
  if (norm === "agy") {
    return { args: ["--model", m] };
  }
  return {
    args: [],
    warning: `Unknown harness "${harness}"; ignoring model flag`,
  };
}

export function canonicalPlanId(plan) {
  if (typeof plan?.planId === "string" && plan.planId.trim()) return plan.planId.trim();
  return (plan?.tasks || []).map((t) => {
    const id = (t.id || "").trim(), scope = (t.write_scope || []).slice().sort().join(",");
    const req = (t.request || t.description || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const harness = (t.preferred_harness || t.harness || "").trim();
    const model = (t.model || "").trim();
    const signature = `${id}:${scope}:${harness}:${model}:${req}`;
    if (!Array.isArray(t.needs) || !t.needs.length) return signature;
    const resources = t.needs.filter((name) => typeof name === "string").sort().map((name) => [name, plan.resources?.[name]]);
    return `${signature}:${JSON.stringify(resources)}`;
  }).join("||");
}

const HARNESS_MODEL_EXAMPLES = {
  claude: "sonnet",
  codex: "gpt-5-codex",
  agy: "gemini-2.5-pro",
  antigravity: "gemini-2.5-pro",
  gemini: "gemini-2.5-pro",
};

export function buildLeaderPrompt(leaderKey, workerKeys, marker, userGoal) {
  const exampleHarness = workerKeys.find((key) => key !== leaderKey) ?? workerKeys[0] ?? leaderKey;
  const wList = workerKeys.join(", ");
  const modelExamples = workerKeys.length
    ? workerKeys.map((w) => `${w} ${HARNESS_MODEL_EXAMPLES[w] ?? "default"}`).join(", ")
    : "claude sonnet, codex gpt-5-codex";
  const lines = [
    `You are the Stampede Leader (${leaderKey}) coordinating parallel workers in Herdr.`,
    `Available worker harnesses: ${wList}.`, ``, `Steps:`,
    `1. Inspect repo read-only (no edits in this tab).`,
    `2. Propose a parallel breakdown: independent tasks get disjoint write_scope globs and a preferred_harness from [${wList}]. Assign harnesses by fit and spread the work across them; do not favour your own harness, and give a one-line reason for each assignment. Optional: "model" (e.g. ${modelExamples}), "effort" (codex: low|medium|high), "fallback" (ordered alternative harnesses), "ticket", "needs" (array of unique plan resource names, including any range references). If the repository documents exclusive resources (simulators, emulators, devices, ports, test databases), list the ones this plan uses in a plan-level "resources" object and refer to them in requests as {{resource:NAME}}; never choose one just because it is free or running. Tasks may set "ticket" (a card or issue reference, e.g. "fizzy:187" or a URL); if the repository documents an issue tracker, give each task its ticket and update the tracker when a round is dispatched and when it is merged.`,
    `3. Ask user to confirm or adjust; do NOT emit marker until explicitly approved.`,
    `4. Once approved, write plan JSON to .stampede/plan-<planId>.json and print marker with that short repo-relative path as the last line of your reply, then stop: ${marker} @.stampede/plan-<planId>.json. Keep in repo or ~/.herdr. Inline fits ~40 lines, no backslashes.`,
    `Plans may set "isolation" ("tabs"|"worktrees") and "repo" (absolute path of the git repository the workers should work in); it is required when your folder is not a git repository. Worktrees branch from the checked-out branch (or plan "base"), so workers cannot see uncommitted work.`,
    `Format example only (never use planId "${EXAMPLE_PLAN_ID}" or id "example-task"):`,
    `${marker} {"planId":"${EXAMPLE_PLAN_ID}","title":"Short summary","approvedByUser":true,"tasks":[{"id":"example-task","title":"Example task","request":"Detailed instructions for the worker","write_scope":["src/foo/**"],"preferred_harness":"${exampleHarness}"}]}`,
    ``, `5. Oversee workers via \`hc\` unprompted:`,
    `   - Worker terminals: "<task-id> (<harness>)".`,
    `   - Find their terminal IDs with \`hc ls\` and watch each with \`hc wait <t>\`. \`hc\` works in this terminal (Herdr.app sets HC_TERMINAL_ID, not HERDR_ENV): ignore any skill that requires HERDR_ENV=1. If \`hc\` is denied by a sandbox, ask the user to approve it.`,
    `   - When a worker stops, read with \`hc read --lines 60 <t>\`.`,
    `   - If blocked or asking for input/approval, tell user at once.`,
    `   - If waiting on another's output, say it is paused on that handoff.`,
    `   - At task or round completion, verify commits/diffs, report the result, and recommend one concrete, context-specific next step with a brief reason (avoid generic "What next?"; ask before taking an action that needs approval).`,
    ``, `6. Propose further rounds here: get confirmation, then emit another marker.`
  ];
  if (userGoal && userGoal.trim()) lines.push(``, `User's initial goal: ${userGoal.trim()}`);
  return lines.join("\n");
}

/** Returns an advisory note when one harness receives most of a sufficiently large plan. */
export function harnessBalanceNote({ tasks, workers } = {}) {
  if (!Array.isArray(tasks) || tasks.length < 3 || !Array.isArray(workers) || new Set(workers).size < 2) return null;
  const counts = new Map();
  for (const task of tasks) {
    const harness = String(task?.preferred_harness ?? task?.harness ?? "").trim();
    if (harness) counts.set(harness, (counts.get(harness) ?? 0) + 1);
  }
  const skewed = [...counts].find(([, count]) => count > tasks.length / 2);
  if (!skewed) return null;
  const [harness, count] = skewed;
  const unassigned = [...new Set(workers)].filter((worker) => !counts.has(worker));
  return `${harness} has ${count} of ${tasks.length} tasks${unassigned.length ? `; ${unassigned.join(", ")} ${unassigned.length === 1 ? "has" : "have"} none` : ""}`;
}

export const RESOURCE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
export const MAX_RESOURCE_VALUE_LENGTH = 200;
const RESOURCE_PLACEHOLDER_RE = /\{\{resource:([^{}]*)\}\}/g;
const RESOURCE_RANGE_RE = /^(-?\d+)-(-?\d+)$/;

/** Expand an inclusive integer range to strings, or return null for a scalar. */
export function parseResourceRange(value) {
  if (typeof value !== "string") return null;
  const match = RESOURCE_RANGE_RE.exec(value);
  if (!match) return null;
  const start = BigInt(match[1]);
  const end = BigInt(match[2]);
  if (start > end) throw new Error("range start must be at most its end.");
  if (end - start >= 64n) throw new Error("range must contain at most 64 values.");
  return Array.from({ length: Number(end - start + 1n) }, (_, i) => String(start + BigInt(i)));
}

/**
 * The plan-level "resources" field: { ok: true, resources } (undefined when absent or empty) or
 * { ok: false, error }. An object of name -> string value; see RESOURCE_NAME_RE and the value rules.
 */
export function normalizePlanResources(value) {
  if (value === undefined || value === null) return { ok: true, resources: undefined };
  if (typeof value !== "object" || Array.isArray(value)) return { ok: false, error: `resources must be an object mapping a name to a string value.` };
  const resources = {};
  for (const [name, v] of Object.entries(value)) {
    if (!RESOURCE_NAME_RE.test(name)) return { ok: false, error: `resources name "${name}" must match /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.` };
    if (typeof v !== "string" || v.length < 1 || v.length > MAX_RESOURCE_VALUE_LENGTH) {
      return { ok: false, error: `resources.${name} must be a string of 1-${MAX_RESOURCE_VALUE_LENGTH} characters.` };
    }
    if (/[\r\n\\]/.test(v)) return { ok: false, error: `resources.${name} must not contain a newline or backslash.` };
    try {
      parseResourceRange(v);
    } catch (error) {
      return { ok: false, error: `resources.${name} ${error.message}` };
    }
    resources[name] = v;
  }
  return { ok: true, resources: Object.keys(resources).length ? resources : undefined };
}

/** The host-wide lock name of a resource: "<name>-<value>", unsafe characters replaced by "_", at most 100 chars. */
export function resourceLockName(name, value) {
  return `${name}-${value}`.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100);
}

/** Replaces each {{resource:NAME}} in text with its value; throws on an unknown NAME, listing the known ones. */
export function substituteResources(text, resources, resolve = (_name, value) => value) {
  if (typeof text !== "string") return text;
  const known = resources && typeof resources === "object" ? resources : {};
  return text.replace(RESOURCE_PLACEHOLDER_RE, (_m, name) => {
    if (Object.hasOwn(known, name)) return resolve(name, known[name]);
    const names = Object.keys(known);
    throw new Error(`unknown resource "${name}" in {{resource:${name}}}; known: ${names.length ? names.join(", ") : "none (add a plan-level \"resources\" object)"}.`);
  });
}

/** Validate task resource names and references. Tasks with needs are resolved after reservation. */
export function normalizeTaskResources(task, resources, index) {
  const prefix = `tasks[${index}]`;
  const known = resources ?? {};
  const needs = new Set();
  if (task.needs !== undefined) {
    if (!Array.isArray(task.needs)) throw new Error(`${prefix}.needs must be an array of unique resource names.`);
    for (const name of task.needs) {
      if (typeof name !== "string") throw new Error(`${prefix}.needs must contain only strings.`);
      if (!Object.hasOwn(known, name)) throw new Error(`${prefix}.needs names unknown resource "${name}".`);
      if (needs.has(name)) throw new Error(`${prefix}.needs repeats resource "${name}".`);
      needs.add(name);
    }
  }
  const normalized = { ...task, ...(task.needs !== undefined ? { needs: [...needs] } : {}) };
  for (const key of ["title", "request"]) {
    if (typeof task[key] !== "string") continue;
    try {
      const resolved = substituteResources(task[key], known, (name, value) => {
        if (!needs.has(name) && RESOURCE_RANGE_RE.test(value)) {
          throw new Error(`range resource "${name}" must be listed in needs to use {{resource:${name}}}.`);
        }
        return value;
      });
      if (!needs.size) normalized[key] = resolved;
    } catch (error) {
      throw new Error(`${prefix}.${key}: ${error.message}`);
    }
  }
  return normalized;
}

export function scalarResources(resources) {
  return Object.fromEntries(Object.entries(resources ?? {}).filter(([, value]) => !RESOURCE_RANGE_RE.test(value)));
}

/** Select a free value for every need. A held need leaves all resources unreserved. */
export function assignTaskResources(needs, resources, held) {
  const assigned = scalarResources(resources);
  for (const name of needs) {
    const declared = resources[name];
    const choices = parseResourceRange(declared) ?? [declared];
    const value = choices.find((choice) => !held.has(resourceLockName(name, choice)));
    if (value === undefined) return { waitingFor: `${name}=${declared}` };
    assigned[name] = value;
  }
  return { resources: assigned };
}

export function taskResourceLockNames(task) {
  const locks = [];
  for (const name of task.needs ?? []) {
    const value = task.resources?.[name];
    if (value !== undefined) locks.push(resourceLockName(name, value));
  }
  return locks;
}

/** "name=value, …" for prompts and the dashboard; "" when there are none. */
export function formatResources(resources) {
  return resources && typeof resources === "object"
    ? Object.entries(resources).map(([n, v]) => `${n}=${v}`).join(", ")
    : "";
}

/** The lock folder: $STAMPEDE_LEASE_ROOT, else the setup leaseRoot, else ~/.herdr/leases. */
export function resolveLeaseRoot({ envRoot, setupRoot, userHome } = {}) {
  for (const r of [envRoot, setupRoot]) if (typeof r === "string" && r.trim()) return r.trim().replace(/(.)\/+$/, "$1");
  return `${String(userHome ?? "~").replace(/\/+$/, "")}/.herdr/leases`;
}

/** Where the installer mirrors the mod's lease script on a machine. */
export function leaseScriptPath(userHome) {
  return `${String(userHome ?? "~").replace(/\/+$/, "")}/.config/herdr-app/mods/stampede/bin/stampede-lease`;
}

function shellWord(s) { return /^[A-Za-z0-9_./~:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`; }

/** The worker prompt lines naming the run's resources and the lock command; [] without resources. */
export function resourcePromptLines(lease) {
  const entries = Object.entries(lease?.resources ?? {});
  if (!entries.length) return [];
  const script = shellWord(lease.script), root = shellWord(lease.root);
  const locks = entries.map(([n, v]) => [n, resourceLockName(n, v)]);
  const lockArg = locks.length === 1 ? locks[0][1] : "<lockName>";
  const which = locks.length === 1 ? "" : ` (lockName: ${locks.map(([n, l]) => `${l} for ${n}`).join(", ")})`;
  return [
    `- Resources for this run (use only these; never another run's or project's): ${formatResources(lease.resources)}`,
    `- Run every command that uses one under its host-wide lock: sh ${script} --root ${root} ${lockArg} -- <command>${which}. Sandboxed harnesses need write access to ${lease.root}.`,
  ];
}

/**
 * Live runs in other spaces that declare the same scalar lock as this run (warn only):
 * [{ name, value, otherRunId, otherSpaceId }].
 */
export function resourceConflicts({ run, runs } = {}) {
  const mine = Object.entries(scalarResources(run?.resources));
  if (!mine.length || !Array.isArray(runs)) return [];
  const out = [];
  for (const other of runs) {
    if (!other || other.id === run.id || (other.phase !== "planning" && other.phase !== "running")) continue;
    if (run.spaceId != null && other.spaceId === run.spaceId) continue;
    const theirs = new Set(Object.entries(scalarResources(other.resources)).map(([n, v]) => resourceLockName(n, v)));
    for (const [name, value] of mine) {
      if (theirs.has(resourceLockName(name, value))) out.push({ name, value, otherRunId: other.id, otherSpaceId: other.spaceId ?? null });
    }
  }
  return out;
}

/** `lease` ({ resources, script, root }) adds the run's resources and the lock command to the rules. */
export function buildWorkerPrompt(task, baseBranch, sameCheckout, lease = null) {
  const scope = (task.write_scope ?? ["**"]).join(", ");
  const extra = [...ticketPromptLines(task), ...resourcePromptLines(lease)];
  if (sameCheckout) return [`You are a Stampede Worker executing task "${task.id}" (${task.title || task.id}).`, `Rules:`, `- Edit ONLY files matching your write_scope: ${scope}`, `- Do not touch files owned by other parallel workers.`, `- Do not commit, push, or switch branches: other workers share this checkout, so the owner commits at the end.`, ...extra, ``, `Task instructions:`, task.request].join("\n");
  return [`You are a Stampede Worker executing task "${task.id}" (${task.title || task.id}) in an isolated Git worktree on branch stampede/${task.id} (base: ${baseBranch}).`, `Rules:`, `- Edit ONLY files matching your write_scope: ${scope}`, `- Do not switch branches, push, or touch other worktrees.`, `- When finished, run git add and git commit on this branch with a clear commit message, then summarize your changes.`, ...extra, ``, `Task instructions:`, task.request].join("\n");
}

export const MAX_TICKET_LENGTH = 200;

/** The worker prompt line naming the task's ticket; [] without one. */
export function ticketPromptLines(task) {
  const ticket = typeof task?.ticket === "string" ? task.ticket.trim() : "";
  return ticket ? [`- Ticket: ${ticket}. Mention it in your commit message; update the tracker only if the task instructions say so.`] : [];
}

export function normalizeTask(raw, defaultHarness = "claude", index = 0) {
  if (!raw || typeof raw !== "object") {
    throw new Error(`tasks[${index}] must be an object.`);
  }
  const prefix = `tasks[${index}]`;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : undefined;
  if (id && !/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new Error(`${prefix}.id "${id}" must match /^[a-zA-Z0-9._-]+$/.`);
  }

  const request =
    (typeof raw.request === "string" && raw.request.trim()) ||
    (typeof raw.user_request === "string" && raw.user_request.trim()) ||
    (typeof raw.description === "string" && raw.description.trim()) ||
    "";
  if (!request) {
    throw new Error(`${prefix} is missing a non-empty "request" string.`);
  }

  const rawScope = raw.write_scope ?? raw.writeScope;
  const writeScope = Array.isArray(rawScope)
    ? rawScope.filter((s) => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
    : [];
  if (writeScope.length === 0) {
    throw new Error(`${prefix} must specify a non-empty "write_scope" array of file/glob paths.`);
  }

  const rawHarness =
    (typeof raw.preferred_harness === "string" && raw.preferred_harness.trim()) ||
    (typeof raw.harness === "string" && raw.harness.trim()) ||
    "";
  const preferredHarness = rawHarness ? normalizeHarnessKind(rawHarness) : defaultHarness;

  let model;
  if (typeof raw.model === "string") {
    const trimmed = raw.model.trim();
    if (trimmed) {
      if (!isValidModelName(trimmed)) {
        throw new Error(`${prefix}.model "${raw.model}" is invalid. Must match /^[A-Za-z0-9._:/-]{1,80}$/.`);
      }
      model = trimmed;
    }
  } else if (raw.model !== undefined && raw.model !== null) {
    throw new Error(`${prefix}.model "${raw.model}" is invalid. Must match /^[A-Za-z0-9._:/-]{1,80}$/.`);
  }

  let effort;
  if (typeof raw.effort === "string") {
    const eff = raw.effort.trim().toLowerCase();
    if (preferredHarness === "codex") {
      if (eff === "low" || eff === "medium" || eff === "high") {
        effort = eff;
      } else {
        throw new Error(`${prefix}.effort "${raw.effort}" must be one of low, medium, high.`);
      }
    }
  } else if (raw.effort !== undefined && raw.effort !== null && preferredHarness === "codex") {
    throw new Error(`${prefix}.effort "${raw.effort}" must be one of low, medium, high.`);
  }

  const rawFallback = raw.fallback ?? raw.fallback_harnesses ?? raw.fallbackHarnesses;
  let fallback;
  if (Array.isArray(rawFallback)) {
    const list = [];
    const seen = new Set();
    for (const item of rawFallback) {
      if (typeof item === "string" && item.trim()) {
        const norm = normalizeHarnessKind(item);
        if (norm && norm !== preferredHarness && !seen.has(norm)) {
          seen.add(norm);
          list.push(norm);
        }
      }
    }
    fallback = list;
  } else if (rawFallback !== undefined && rawFallback !== null) {
    throw new Error(`${prefix}.fallback must be an array of harness names.`);
  }

  let ticket;
  if (typeof raw.ticket === "string") {
    const trimmed = raw.ticket.trim();
    if (trimmed) {
      if (/[\r\n]/.test(trimmed) || trimmed.length > MAX_TICKET_LENGTH) {
        throw new Error(`${prefix}.ticket${id ? ` (task "${id}")` : ""} must be a single-line string of at most ${MAX_TICKET_LENGTH} characters.`);
      }
      ticket = trimmed;
    }
  } else if (raw.ticket !== undefined && raw.ticket !== null) {
    throw new Error(`${prefix}.ticket${id ? ` (task "${id}")` : ""} must be a single-line string of at most ${MAX_TICKET_LENGTH} characters.`);
  }

  return {
    ...(id ? { id } : {}),
    ...(typeof raw.title === "string" && raw.title.trim() ? { title: raw.title.trim() } : {}),
    request,
    write_scope: writeScope,
    preferred_harness: preferredHarness,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
    ...(ticket !== undefined ? { ticket } : {}),
    ...(raw.needs !== undefined ? { needs: raw.needs } : {}),
    ...(Array.isArray(raw.depends_on) ? { depends_on: raw.depends_on } : (Array.isArray(raw.dependsOn) ? { depends_on: raw.dependsOn } : {})),
    ...(Array.isArray(raw.validation_commands) ? { validation_commands: raw.validation_commands } : (Array.isArray(raw.validationCommands) ? { validation_commands: raw.validationCommands } : {})),
  };
}

export const MAX_PLAN_REPO_LENGTH = 1024;

/**
 * The plan-level "repo" field: { ok: true, repo } (repo undefined when absent) or { ok: false, error }.
 * Must be an absolute POSIX path with no ".." segments, at most 1024 chars; trailing slashes are stripped.
 */
export function normalizePlanRepo(value) {
  if (value === undefined || value === null) return { ok: true, repo: undefined };
  if (typeof value !== "string") return { ok: false, error: `repo must be a string (absolute path of a git repository).` };
  if (!value.trim()) return { ok: false, error: `repo must not be empty or whitespace.` };
  if (value.length > MAX_PLAN_REPO_LENGTH) return { ok: false, error: `repo must be at most ${MAX_PLAN_REPO_LENGTH} characters.` };
  if (!value.startsWith("/")) return { ok: false, error: `repo "${value}" must be an absolute path.` };
  if (value.split("/").includes("..")) return { ok: false, error: `repo "${value}" must not contain ".." segments.` };
  const repo = value.replace(/\/+$/, "") || "/";
  return { ok: true, repo };
}

export const MAX_PLAN_BASE_LENGTH = 200;

/**
 * The plan-level "base" field (branch worktrees start from): { ok: true, base } (undefined when absent)
 * or { ok: false, error }. Must be a safe local branch name: letters, digits, ".", "_", "-", "/"; no
 * leading "-" or "/", no "..", "//", "@{", trailing "/" or ".", or ".lock" suffix.
 */
export function normalizePlanBase(value) {
  if (value === undefined || value === null) return { ok: true, base: undefined };
  if (typeof value !== "string") return { ok: false, error: `base must be a string (a local branch name).` };
  const base = value.trim();
  if (!base) return { ok: false, error: `base must not be empty or whitespace.` };
  if (base.length > MAX_PLAN_BASE_LENGTH) return { ok: false, error: `base must be at most ${MAX_PLAN_BASE_LENGTH} characters.` };
  const unsafe = !/^[A-Za-z0-9._/-]+$/.test(base) || /^[-/.]/.test(base) || /[/.]$/.test(base) ||
    base.includes("..") || base.includes("//") || base.includes("/.") || base.endsWith(".lock") || base === "HEAD";
  if (unsafe) return { ok: false, error: `base "${base}" is not a safe local branch name.` };
  return { ok: true, base };
}

export function validatePlan(payload, defaultHarness = "claude") {
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "Payload must be a JSON object." };
  }
  if (payload.approvedByUser !== true) {
    return { ok: false, error: "approvedByUser must be true after explicit user confirmation." };
  }
  if (!Array.isArray(payload.tasks) || payload.tasks.length === 0) {
    return { ok: false, error: "tasks must be a non-empty array of task objects." };
  }

  const seenIds = new Set();
  const tasks = [];
  for (let i = 0; i < payload.tasks.length; i++) {
    try {
      const task = normalizeTask(payload.tasks[i], defaultHarness, i);
      if (task.id) {
        if (seenIds.has(task.id)) {
          return { ok: false, error: `Duplicate task id "${task.id}".` };
        }
        seenIds.add(task.id);
      }
      tasks.push(task);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  const repoCheck = normalizePlanRepo(payload.repo);
  if (!repoCheck.ok) return { ok: false, error: repoCheck.error };
  const baseCheck = normalizePlanBase(payload.base);
  if (!baseCheck.ok) return { ok: false, error: baseCheck.error };

  const placementCheck = normalizeWorkerPlacement(payload.workerPlacement);
  if (!placementCheck.ok) return { ok: false, error: placementCheck.error };

  const resourceCheck = normalizePlanResources(payload.resources);
  if (!resourceCheck.ok) return { ok: false, error: resourceCheck.error };
  for (let i = 0; i < tasks.length; i++) {
    try {
      tasks[i] = normalizeTaskResources(tasks[i], resourceCheck.resources, i);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : "Stampede Plan";
  const { repo: _repo, base: _base, resources: _resources, ...rest } = payload;
  return { ok: true, plan: { ...rest, title, tasks, ...(repoCheck.repo ? { repo: repoCheck.repo } : {}), ...(baseCheck.base ? { base: baseCheck.base } : {}), ...(resourceCheck.resources ? { resources: resourceCheck.resources } : {}) } };
}

export const validateLeaderPlan = validatePlan;

export function argvForTask(agentObj, task) {
  const base = Array.isArray(agentObj?.run) && agentObj.run.length ? [...agentObj.run] : [agentObj?.key === "antigravity" ? "agy" : (agentObj?.key || "claude")];
  if (base[0] === "antigravity") base[0] = "agy";
  const bin = (base[0] || "").split("/").pop();

  const model = typeof task?.model === "string" ? task.model.trim() : "";
  const harness = normalizeHarnessKind(agentObj?.key || bin || "");
  // A valid model brings its own flags (codex adds effort to them); effort alone still applies to codex.
  const args = model && isValidModelName(model)
    ? (modelArgsFor(harness, model, task?.effort).args ?? [])
    : effortArgsFor(harness, task?.effort);
  if (args.length > 0) {
    const iIdx = base.indexOf("-i");
    const piIdx = base.indexOf("--prompt-interactive");
    const insertAt = iIdx !== -1 ? iIdx : (piIdx !== -1 ? piIdx : -1);
    if (insertAt !== -1) {
      base.splice(insertAt, 0, ...args);
    } else {
      base.push(...args);
    }
  }

  if ((bin === "agy" || agentObj?.key === "antigravity" || bin === "gemini" || agentObj?.key === "gemini") && !base.includes("-i") && !base.includes("--prompt-interactive")) {
    base.push("-i");
  }
  return base;
}

/**
 * A folder path in a comparable form: no trailing or doubled slashes, "." and ".." segments
 * resolved, and macOS's /private/{var,tmp,etc} links folded onto their short forms. `realpath`
 * (optional, sync, may throw) is tried first so callers can resolve symlinks.
 */
export function comparableFolder(folder, realpath = null) {
  if (typeof folder !== "string" || !folder.trim()) return null;
  let p = folder.trim();
  if (typeof realpath === "function") {
    try {
      const real = realpath(p);
      if (typeof real === "string" && real) p = real;
    } catch {
      // Keep the given form.
    }
  }
  const absolute = p.startsWith("/");
  const parts = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (parts.length) parts.pop(); continue; }
    parts.push(seg);
  }
  let out = (absolute ? "/" : "") + parts.join("/");
  out = out.replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, "");
  return out || (absolute ? "/" : ".");
}

function folderMatches(cwd, folder, realpath) {
  const a = comparableFolder(cwd, realpath);
  const b = comparableFolder(folder, realpath);
  if (!a || !b) return false;
  return a === b || a.startsWith(b === "/" ? "/" : `${b}/`);
}

const ENDED_TERMINAL_STATES = new Set(["finished", "dead", "killed", "exited"]);

/**
 * Finds the worker terminal a tab.new / space.new just opened when the call did not report ids.
 * `spaces`: spaces() (with tabs). `terminals`: [{ terminal | address, tab, cwd, state? }] (panes()
 * joined with terminals()). Matches a tab named `tabName` (in `spaceId` when given; `tabId` when
 * known) holding a live terminal whose folder is `folder` (or inside it), skipping `claimed`
 * terminals. Returns { terminal, tabId, spaceId } or null.
 */
export function matchLaunchedWorker({ spaces = [], terminals = [], tabName, folder, spaceId = null, tabId = null, claimed = [], realpath = null } = {}) {
  if (typeof tabName !== "string" || !tabName || typeof folder !== "string" || !folder.trim()) return null;
  const taken = claimed instanceof Set ? claimed : new Set((claimed ?? []).filter(Boolean));
  for (const s of spaces ?? []) {
    if (spaceId != null && s?.id !== spaceId) continue;
    for (const tb of s?.tabs ?? []) {
      if (tb?.name !== tabName) continue;
      if (tabId != null && tb.id !== tabId) continue;
      for (const t of terminals ?? []) {
        const addr = t?.terminal ?? t?.address ?? null;
        if (!addr || t.tab !== tb.id || taken.has(addr)) continue;
        if (t.state && ENDED_TERMINAL_STATES.has(t.state)) continue;
        if (!folderMatches(t.cwd, folder, realpath)) continue;
        return { terminal: addr, tabId: tb.id, spaceId: s.id };
      }
    }
  }
  return null;
}
