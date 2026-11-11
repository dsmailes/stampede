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

function smartJoinWrappedJson(fromBrace) {
  const lines = fromBrace.split(/\r?\n/).map((l) => l.replace(/^[\s│┃▏▕┆╎•*>]+/g, "").replace(/[\s│┃▏▕┆╎]+$/g, ""));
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
    const firstLine = after.split(/\r?\n/)[0] ?? "";
    if (/^\s*`<|^\s*<single-line/i.test(firstLine)) continue;
    const file = firstLine.match(/^\s*@([^\s]+)/);
    if (file) return { status: "file", ref: file[1] };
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

export async function resolvePlanFile(ref, { repo, home, readFile, realpath }) {
  try {
    if (typeof ref !== "string" || !ref || ref.split("/").includes("..")) throw new Error("Invalid plan path");
    const repoReal = await realpath(repo);
    const homeHerdrReal = await realpath(joinPosix(home, ".herdr"));
    const candidate = resolvePosix(repo, ref);
    const resolved = await realpath(candidate);
    const inside = (base) => resolved === base || resolved.startsWith(`${base === "/" ? "" : base}/`);
    if (!inside(repoReal) && !inside(homeHerdrReal)) throw new Error("Plan path is outside the repository and ~/.herdr");
    const content = await readFile(resolved, "utf8");
    const plan = JSON.parse(String(content));
    if (!plan || typeof plan !== "object" || isExamplePlan(plan)) throw new Error("Invalid or reserved example plan");
    return { ok: true, plan, path: resolved };
  } catch (error) { return { ok: false, error: error?.message ?? String(error) }; }
}

export function markerKey(textOrRef) {
  let hash = 0x811c9dc5;
  const value = String(textOrRef ?? "");
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function legacyIsolationGuess(plan) {
  return (plan?.tasks ?? []).some((t) => /in this same checkout|do not commit/i.test(String(t.request ?? ""))) ? "tabs" : "worktrees";
}
export function resolveIsolation(run, plan) {
  return ["tabs", "worktrees"].includes(plan?.isolation) ? plan.isolation : (["tabs", "worktrees"].includes(run?.isolation) ? run.isolation : "worktrees");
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

export function canonicalPlanId(plan) {
  if (typeof plan?.planId === "string" && plan.planId.trim()) return plan.planId.trim();
  return (plan?.tasks || []).map((t) => {
    const id = (t.id || "").trim(), scope = (t.write_scope || []).slice().sort().join(",");
    const req = (t.request || t.description || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const harness = (t.preferred_harness || t.harness || "").trim();
    return `${id}:${scope}:${harness}:${req}`;
  }).join("||");
}

export function buildLeaderPrompt(leaderKey, workerKeys, marker, userGoal) {
  const wList = workerKeys.join(", ");
  const lines = [
    `You are the Stampede Leader (${leaderKey}) coordinating a parallel multi-harness coding stampede in Herdr.`,
    `Available parallel worker harnesses: ${wList}.`, ``, `Follow these steps:`,
    `1. Inspect the repository in read-only mode (do not edit files in this Leader tab).`,
    `2. Propose a parallel task breakdown where independent tasks have disjoint write_scope globs and assign each task a preferred_harness from [${wList}].`,
    `3. Ask the user to confirm or adjust the plan. Do NOT emit the handoff marker until the user explicitly approves.`,
    `4. Once approved, prefer writing the plan JSON to .stampede/plan-<planId>.json in the repository, then emit the marker on one line: ${marker} @.stampede/plan-<planId>.json. The file must be inside the repository or ~/.herdr. Inline markers must fit on one screen (under ~40 lines) and must not contain backslashes because Markdown rendering strips them.`,
    `An optional "isolation" plan field may be "tabs" or "worktrees".`,
    `Format example only: never use planId "${EXAMPLE_PLAN_ID}" or task id "example-task" (Stampede ignores planId ${EXAMPLE_PLAN_ID}):`,
    `${marker} {"planId":"${EXAMPLE_PLAN_ID}","title":"Short summary","approvedByUser":true,"tasks":[{"id":"example-task","title":"Example task","request":"Detailed instructions for the worker","write_scope":["src/foo/**"],"preferred_harness":"${workerKeys[0] ?? leaderKey}"}]}`,
    ``, `5. Oversee dispatched workers via \`hc\` without waiting for the user to prompt you:`,
    `   - Stampede will automatically launch worker terminals named "<task-id> (<harness>)".`,
    `   - Run \`hc ls\` to identify their terminal IDs, then start a background watcher for each with \`hc wait <t>\`.`,
    `   - When a worker stops working, inspect its progress with \`hc read --lines 60 <t>\`.`,
    `   - If a worker is blocked or asking for user input/approval, report it to the user immediately.`,
    `   - If a worker has a dependency on another worker's deliverable, clearly explain that it is paused waiting on that handoff.`,
    `   - If a worker finished, verify its tickets, git commits, or diffs, and report the completion evidence.`,
    ``, `6. You can coordinate multiple rounds of tasks in this same Leader session. Propose the next batch, get user confirmation, and emit another handoff marker.`
  ];
  if (userGoal && userGoal.trim()) lines.push(``, `User's initial goal: ${userGoal.trim()}`);
  return lines.join("\n");
}

export function buildWorkerPrompt(task, baseBranch, sameCheckout) {
  const scope = (task.write_scope ?? ["**"]).join(", ");
  if (sameCheckout) return [`You are a Stampede Worker executing task "${task.id}" (${task.title || task.id}).`, `Rules:`, `- Edit ONLY files matching your write_scope: ${scope}`, `- Do not touch files owned by other parallel workers.`, `- Do not commit, push, or switch branches: other workers share this checkout, so the owner commits at the end.`, ``, `Task instructions:`, task.request].join("\n");
  return [`You are a Stampede Worker executing task "${task.id}" (${task.title || task.id}) in an isolated Git worktree on branch stampede/${task.id} (base: ${baseBranch}).`, `Rules:`, `- Edit ONLY files matching your write_scope: ${scope}`, `- Do not switch branches, push, or touch other worktrees.`, `- When finished, run git add and git commit on this branch with a clear commit message, then summarize your changes.`, ``, `Task instructions:`, task.request].join("\n");
}
export function argvForTask(agentObj) {
  const base = Array.isArray(agentObj?.run) && agentObj.run.length ? [...agentObj.run] : [agentObj?.key === "antigravity" ? "agy" : (agentObj?.key || "claude")];
  if (base[0] === "antigravity") base[0] = "agy";
  const bin = (base[0] || "").split("/").pop();
  if ((bin === "agy" || agentObj?.key === "antigravity" || bin === "gemini" || agentObj?.key === "gemini") && !base.includes("-i") && !base.includes("--prompt-interactive")) base.push("-i");
  return base;
}
