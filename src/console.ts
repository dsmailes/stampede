// Interactive Stampede Console for Herdr:
// 1. Discover & choose Leader + Worker harnesses (persisted in setup.json).
// 2. Interactive harness sign-in & folder-trust warmup in focused Herdr tabs.
// 3. Leader planning tab with user-approved `STAMPEDE_PLAN_<token>:` handoff.
// 4. Automatic parallel worktree execution (`runTasks`) + serial integration (`integrateTasks`).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, rmSync, rmdirSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { HerdrAdapter, type StartOutcome } from "./adapters/herdr.js";
import { createGitAdapter, type GitAdapter } from "./adapters/git.js";
import { HERDR_HARNESS_KINDS, normalizeHarnessKind } from "./adapters/harnesses.js";
import { isValidModelName } from "./adapters/model-args.js";
import { Store } from "./storage/store.js";
import {
  initProject,
  planTasks,
  runTasks,
  integrateTasks,
  formatStatus,
  statusView,
  type PlanInput,
  type ConcurrentRunResult,
  type IntegrationRunResult,
} from "./coordinator.js";

export interface HarnessCatalogEntry {
  kind: string;
  label: string;
  bin: string;
}

export const HARNESS_CATALOG: readonly HarnessCatalogEntry[] = [
  { kind: "claude", label: "Claude Code", bin: "claude" },
  { kind: "codex", label: "OpenAI Codex", bin: "codex" },
  { kind: "gemini", label: "Gemini CLI", bin: "gemini" },
  { kind: "opencode", label: "OpenCode", bin: "opencode" },
  { kind: "cursor", label: "Cursor Agent", bin: "cursor" },
  { kind: "aidev", label: "Augment (aidev)", bin: "aidev" },
  { kind: "aider", label: "Aider", bin: "aider" },
  { kind: "amp", label: "Sourcegraph Amp", bin: "amp" },
  { kind: "autodev", label: "AutoDev", bin: "autodev" },
  { kind: "canary", label: "Canary", bin: "canary" },
  { kind: "cheshire", label: "Cheshire", bin: "cheshire" },
  { kind: "cline", label: "Cline", bin: "cline" },
  { kind: "continue", label: "Continue", bin: "continue" },
  { kind: "crush", label: "Charm Crush", bin: "crush" },
  { kind: "droid", label: "Factory Droid", bin: "droid" },
  { kind: "goose", label: "Block Goose", bin: "goose" },
  { kind: "kilocode", label: "Kilo Code", bin: "kilocode" },
  { kind: "kimi", label: "Kimi CLI", bin: "kimi" },
  { kind: "kiro", label: "AWS Kiro", bin: "kiro" },
  { kind: "mentat", label: "Mentat", bin: "mentat" },
  { kind: "openhands", label: "OpenHands", bin: "openhands" },
  { kind: "pearai", label: "PearAI", bin: "pearai" },
  { kind: "plandex", label: "Plandex", bin: "plandex" },
  { kind: "qwen", label: "Qwen Code", bin: "qwen" },
];

export interface StampedeSetup {
  leader: string;
  workers: string[];
}

export function isBinaryOnPath(bin: string): boolean {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function detectInstalledHarnesses(checkBin: (bin: string) => boolean = isBinaryOnPath): Set<string> {
  const installed = new Set<string>();
  for (const h of HARNESS_CATALOG) {
    if (checkBin(h.bin)) installed.add(h.kind);
  }
  return installed;
}

export function resolveByToken(token: string): string | null {
  const trimmed = normalizeHarnessKind(token);
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (Number.isInteger(num) && num >= 1 && num <= HARNESS_CATALOG.length) {
    return HARNESS_CATALOG[num - 1]!.kind;
  }
  const found = HARNESS_CATALOG.find((h) => h.kind === trimmed);
  if (found) return found.kind;
  if ((HERDR_HARNESS_KINDS as readonly string[]).includes(trimmed)) return trimmed;
  return null;
}

export function parseSingleHarness(input: string | undefined, fallback: string): string {
  if (!input || !input.trim()) return fallback;
  const kind = resolveByToken(input);
  if (!kind) {
    throw new Error(`Unknown harness "${input.trim()}". Enter a harness name (e.g. claude) or number 1-${HARNESS_CATALOG.length}.`);
  }
  return kind;
}

export function parseHarnessList(input: string | undefined, fallback: string[]): string[] {
  if (!input || !input.trim()) return [...fallback];
  const tokens = input
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return [...fallback];
  const out: string[] = [];
  for (const tok of tokens) {
    const kind = resolveByToken(tok);
    if (!kind) {
      throw new Error(`Unknown harness "${tok}". Enter harness names or numbers 1-${HARNESS_CATALOG.length}.`);
    }
    if (!out.includes(kind)) out.push(kind);
  }
  return out;
}

export function defaultSetupFile(repo: string = process.cwd()): string {
  const configDir = process.env.HERDR_PLUGIN_CONFIG_DIR || join(repo, ".stampede-state");
  return join(configDir, "setup.json");
}

export function loadSetup(setupPath: string = defaultSetupFile()): StampedeSetup | null {
  if (!existsSync(setupPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(setupPath, "utf8")) as Partial<StampedeSetup>;
    if (
      typeof raw.leader === "string" &&
      raw.leader.trim() &&
      Array.isArray(raw.workers) &&
      raw.workers.length > 0 &&
      raw.workers.every((w) => typeof w === "string" && w.trim())
    ) {
      return {
        leader: raw.leader.trim(),
        workers: raw.workers.map((w) => w.trim()),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveSetup(setup: StampedeSetup, setupPath: string = defaultSetupFile()): void {
  mkdirSync(dirname(setupPath), { recursive: true });
  writeFileSync(setupPath, JSON.stringify(setup, null, 2), "utf8");
}

// ---------- Terminal wrapped-JSON marker parser ----------

function parseBalancedJson(slice: string): unknown | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) {
        const candidate = slice.slice(0, i + 1);
        try {
          return JSON.parse(candidate);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function cleanAndJoinFromBrace(slice: string, joinInsertedSpace: boolean): string {
  const rawLines = slice.split(/\r?\n/);
  const cleanedLines = rawLines.map((line) =>
    line
      .replace(/^[\s│┃▏▕┆╎•*>]+/g, "")
      .replace(/[\s│┃▏▕┆╎]+$/g, ""),
  );
  let out = "";
  for (const part of cleanedLines) {
    if (!part) continue;
    if (!out) {
      out = part;
      continue;
    }
    const prev = out[out.length - 1]!;
    const next = part[0]!;
    const lastQuote = out.lastIndexOf('"');
    const afterQuote = lastQuote >= 0 ? out.slice(lastQuote + 1) : "";
    const inSpacedProse = afterQuote.includes(" ");
    const structural =
      prev === "{" ||
      prev === "[" ||
      prev === "," ||
      prev === ":" ||
      prev === '"' ||
      next === "}" ||
      next === "]" ||
      next === "," ||
      next === ":" ||
      next === '"';
    if (structural || (!joinInsertedSpace && !inSpacedProse)) {
      out += part;
    } else {
      out += ` ${part}`;
    }
  }
  return out;
}

/**
 * Extracts a JSON object emitted after a unique marker prefix (e.g. `STAMPEDE_PLAN_1a2b3c4d:`)
 * from terminal pane text, tolerating hard-wrapped lines and TUI box borders.
 */
export function extractPlanMarker(text: string, prefix: string): unknown | null {
  let searchFrom = text.length;
  while (searchFrom > 0) {
    const idx = text.lastIndexOf(prefix, searchFrom - 1);
    if (idx === -1) return null;
    searchFrom = idx;
    const afterPrefix = text.slice(idx + prefix.length);
    const firstLine = afterPrefix.split(/\r?\n/)[0] ?? "";
    // Ignore instructional lines where the marker is quoted or shown with a placeholder.
    if (/^\s*`<|^\s*<single-line/i.test(firstLine)) continue;
    const braceStart = afterPrefix.indexOf("{");
    if (braceStart === -1) continue;
    const fromBrace = afterPrefix.slice(braceStart);

    const direct = parseBalancedJson(fromBrace);
    if (direct !== null) {
      if (direct && typeof direct === "object" && (direct as Record<string, unknown>).planId === "EXAMPLE") continue;
      return direct;
    }

    const joinedTight = cleanAndJoinFromBrace(fromBrace, false);
    const parsedTight = parseBalancedJson(joinedTight);
    if (parsedTight !== null) {
      if (parsedTight && typeof parsedTight === "object" && (parsedTight as Record<string, unknown>).planId === "EXAMPLE") continue;
      return parsedTight;
    }

    const joinedSpaced = cleanAndJoinFromBrace(fromBrace, true);
    const parsedSpaced = parseBalancedJson(joinedSpaced);
    if (parsedSpaced !== null) {
      if (parsedSpaced && typeof parsedSpaced === "object" && (parsedSpaced as Record<string, unknown>).planId === "EXAMPLE") continue;
      return parsedSpaced;
    }
  }
  return null;
}

// ---------- Leader Plan Validation & Prompt ----------

export interface ValidatedLeaderPlan {
  title: string;
  tasks: PlanInput[];
  resources?: Record<string, string>;
}

export type LeaderPlanCheck =
  | { ok: true; plan: ValidatedLeaderPlan }
  | { ok: false; error: string };

export function resourceLockName(name: string, value: string): string {
  const raw = `${name}-${value}`;
  return raw.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100);
}

export const MAX_RESOURCE_RANGE_VALUES = 64;

/**
 * Parse a resource range value "A-B" (non-negative integers, A <= B, at most 64 values).
 * Returns null when the value is not range-shaped (a plain value), or an error string when
 * it is range-shaped but invalid.
 */
export function parseResourceRange(value: string): { start: number; end: number } | { error: string } | null {
  const m = /^(\d+)-(\d+)$/.exec(value);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { error: "range bounds are too large" };
  if (start > end) return { error: `range start ${start} is greater than end ${end}` };
  if (end - start + 1 > MAX_RESOURCE_RANGE_VALUES) {
    return { error: `range has ${end - start + 1} values (at most ${MAX_RESOURCE_RANGE_VALUES})` };
  }
  return { start, end };
}

function isValidRange(value: string): boolean {
  const r = parseResourceRange(value);
  return r !== null && !("error" in r);
}

/**
 * Replace {{resource:NAME}} placeholders with values from `resources`. When `rangeNames` is given,
 * a placeholder naming one of them throws: a range is only usable by a task that lists it in "needs"
 * (and then `resources` carries that task's assigned value instead of the range).
 */
export function substituteResources(
  text: string,
  resources: Record<string, string> = {},
  rangeNames: ReadonlySet<string> = new Set(),
): string {
  return text.replace(/\{\{resource:([^}]+)\}\}/g, (_match, name) => {
    const key = name.trim();
    if (rangeNames.has(key)) {
      throw new Error(
        `Resource "${key}" is a range (${resources[key] ?? "A-B"}); a task must list it in "needs" to reference {{resource:${key}}}.`,
      );
    }
    if (Object.prototype.hasOwnProperty.call(resources, key)) {
      return resources[key]!;
    }
    const known = Object.keys(resources);
    const knownList = known.length > 0 ? known.join(", ") : "none";
    throw new Error(`Unknown resource "${key}" in placeholder. Known resources: ${knownList}.`);
  });
}

export function defaultLeaseScriptPath(): string {
  return fileURLToPath(new URL("../herdr-app/mods/stampede/bin/stampede-lease", import.meta.url));
}

export function defaultLeaseRoot(): string {
  return process.env.STAMPEDE_LEASE_ROOT || "~/.herdr/leases";
}

function determineLockName(
  requestRaw: string,
  titleRaw: string | undefined,
  resources: Record<string, string>,
  needs: readonly string[] = [],
): string {
  if (needs.length === 1) {
    const name = needs[0]!;
    return resourceLockName(name, resources[name]!);
  }
  const matches = new Set<string>();
  const re = /\{\{resource:([^}]+)\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(requestRaw)) !== null) {
    const k = m[1]!.trim();
    if (Object.prototype.hasOwnProperty.call(resources, k)) matches.add(k);
  }
  if (titleRaw) {
    while ((m = re.exec(titleRaw)) !== null) {
      const k = m[1]!.trim();
      if (Object.prototype.hasOwnProperty.call(resources, k)) matches.add(k);
    }
  }

  if (matches.size === 1) {
    const name = [...matches][0]!;
    return resourceLockName(name, resources[name]!);
  }
  const entries = Object.entries(resources);
  if (entries.length === 1) {
    return resourceLockName(entries[0]![0], entries[0]![1]);
  }
  return "<lockName>";
}

export function validateLeaderPlan(payload: unknown, defaultHarness: string): LeaderPlanCheck {
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "Payload must be a JSON object." };
  }
  const obj = payload as Record<string, unknown>;
  if (obj.approvedByUser !== true) {
    return { ok: false, error: "approvedByUser must be true after explicit user confirmation." };
  }
  if (!Array.isArray(obj.tasks) || obj.tasks.length === 0) {
    return { ok: false, error: "tasks must be a non-empty array of task objects." };
  }

  let validatedResources: Record<string, string> | undefined;
  if (obj.resources !== undefined) {
    if (!obj.resources || typeof obj.resources !== "object" || Array.isArray(obj.resources)) {
      return { ok: false, error: "resources must be an object mapping names to string values." };
    }
    const resObj = obj.resources as Record<string, unknown>;
    const nameRegex = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
    const resMap: Record<string, string> = {};
    for (const [name, val] of Object.entries(resObj)) {
      if (!nameRegex.test(name)) {
        return { ok: false, error: `Invalid resource name "${name}". Must match /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.` };
      }
      if (typeof val !== "string") {
        return { ok: false, error: `Resource "${name}" value must be a string.` };
      }
      if (val.length < 1 || val.length > 200) {
        return { ok: false, error: `Resource "${name}" value must be between 1 and 200 characters.` };
      }
      if (val.includes("\n") || val.includes("\r")) {
        return { ok: false, error: `Resource "${name}" value must not contain newlines.` };
      }
      if (val.includes("\\")) {
        return { ok: false, error: `Resource "${name}" value must not contain backslashes.` };
      }
      resMap[name] = val;
    }
    validatedResources = resMap;
  }

  // Valid range resources ("A-B"); each task that needs one is assigned its own value in turn.
  const rangeNames = new Set(
    Object.entries(validatedResources ?? {}).filter(([, v]) => isValidRange(v)).map(([k]) => k),
  );
  const rangeCursor = new Map<string, number>();

  const seenIds = new Set<string>();
  const tasks: PlanInput[] = [];
  for (let i = 0; i < obj.tasks.length; i++) {
    const raw = obj.tasks[i];
    if (!raw || typeof raw !== "object") {
      return { ok: false, error: `tasks[${i}] must be an object.` };
    }
    const t = raw as Record<string, unknown>;
    const id = typeof t.id === "string" && t.id.trim() ? t.id.trim() : undefined;
    if (id) {
      if (!/^[a-zA-Z0-9._-]+$/.test(id)) {
        return { ok: false, error: `tasks[${i}].id "${id}" must match /^[a-zA-Z0-9._-]+$/.` };
      }
      if (seenIds.has(id)) {
        return { ok: false, error: `Duplicate task id "${id}".` };
      }
      seenIds.add(id);
    }
    let request =
      (typeof t.request === "string" && t.request.trim()) ||
      (typeof t.user_request === "string" && t.user_request.trim()) ||
      (typeof t.description === "string" && t.description.trim()) ||
      "";
    if (!request) {
      return { ok: false, error: `tasks[${i}] is missing a non-empty "request" string.` };
    }
    const rawScope = t.write_scope ?? t.writeScope;
    const writeScope = Array.isArray(rawScope)
      ? rawScope.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
      : [];
    if (writeScope.length === 0) {
      return { ok: false, error: `tasks[${i}] must specify a non-empty "write_scope" array of file/glob paths.` };
    }
    const rawDeps = t.depends_on ?? t.dependsOn;
    const dependsOn = Array.isArray(rawDeps)
      ? rawDeps.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
      : [];
    const rawCmds = t.validation_commands ?? t.validationCommands;
    const validationCommands = Array.isArray(rawCmds)
      ? rawCmds.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
      : undefined;
    const rawHarness =
      (typeof t.preferred_harness === "string" && t.preferred_harness.trim()) ||
      (typeof t.harness === "string" && t.harness.trim()) ||
      "";
    const harness = rawHarness ? normalizeHarnessKind(rawHarness) : defaultHarness;
    const rawTitle = typeof t.title === "string" && t.title.trim() ? t.title.trim() : undefined;
    const rawRequest = request;
    let title = rawTitle;

    let needs: string[] | undefined;
    if (t.needs !== undefined && t.needs !== null) {
      if (!Array.isArray(t.needs) || t.needs.some((n) => typeof n !== "string" || !n.trim())) {
        return { ok: false, error: `tasks[${i}].needs must be an array of plan resource names.` };
      }
      needs = [];
      for (const rawName of t.needs as string[]) {
        const name = rawName.trim();
        if (needs.includes(name)) {
          return { ok: false, error: `tasks[${i}].needs lists resource "${name}" more than once.` };
        }
        if (!validatedResources || !Object.prototype.hasOwnProperty.call(validatedResources, name)) {
          const known = validatedResources ? Object.keys(validatedResources) : [];
          return {
            ok: false,
            error: `tasks[${i}].needs names unknown resource "${name}". Known resources: ${known.length > 0 ? known.join(", ") : "none"}.`,
          };
        }
        const range = parseResourceRange(validatedResources[name]!);
        if (range && "error" in range) {
          return { ok: false, error: `Resource "${name}" value "${validatedResources[name]}" is an invalid range: ${range.error}.` };
        }
        needs.push(name);
      }
    }

    // This task's view of the resources: each needed range resolves to the value assigned to this task.
    const taskResources: Record<string, string> | undefined = validatedResources ? { ...validatedResources } : undefined;
    for (const name of needs ?? []) {
      const range = parseResourceRange(validatedResources![name]!);
      if (range && !("error" in range)) {
        const idx = rangeCursor.get(name) ?? 0;
        rangeCursor.set(name, idx + 1);
        taskResources![name] = String(range.start + (idx % (range.end - range.start + 1)));
      }
    }
    const unneededRanges = new Set([...rangeNames].filter((n) => !(needs ?? []).includes(n)));

    try {
      if (title) {
        title = substituteResources(title, taskResources, unneededRanges);
      }
      request = substituteResources(request, taskResources, unneededRanges);
    } catch (err) {
      return { ok: false, error: `tasks[${i}]: ${(err as Error).message}` };
    }

    const resourceLocks = (needs ?? []).map((n) => resourceLockName(n, taskResources![n]!));

    if (taskResources && Object.keys(taskResources).length > 0) {
      const resList = Object.entries(taskResources)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      const leaseScript = defaultLeaseScriptPath();
      const root = defaultLeaseRoot();
      const lockName = determineLockName(rawRequest, rawTitle, taskResources, needs);
      const line1 = `Resources for this run (use only these; never another run's or project's): ${resList}`;
      const line2 = `Run every command that uses one under its host-wide lock: sh ${leaseScript} --root ${root} ${lockName} -- <command>. Sandboxed harnesses need write access to ${root}.`;
      request = `${request.trim()}\n\n${line1}\n${line2}`;
    }

    let ticket: string | undefined;
    if (t.ticket !== undefined && t.ticket !== null) {
      if (typeof t.ticket !== "string") {
        return { ok: false, error: `tasks[${i}].ticket must be a single-line string of at most 200 characters.` };
      }
      if (/[\r\n]/.test(t.ticket)) {
        return { ok: false, error: `tasks[${i}].ticket must be a single-line string of at most 200 characters.` };
      }
      const trimmedTicket = t.ticket.trim();
      if (trimmedTicket.length > 200) {
        return { ok: false, error: `tasks[${i}].ticket must be a single-line string of at most 200 characters.` };
      }
      if (trimmedTicket.length > 0) {
        ticket = trimmedTicket;
      }
    }
    if (ticket) {
      request = `${request.trim()}\n\n- Ticket: ${ticket}. Mention it in your commit message; update the tracker only if the task instructions say so.`;
    }

    let model: string | undefined;
    if (t.model !== undefined) {
      if (typeof t.model !== "string") return { ok: false, error: `tasks[${i}].model must be a string.` };
      model = t.model.trim();
      if (model && !isValidModelName(model)) return { ok: false, error: `tasks[${i}].model is invalid.` };
    }
    const effort = t.effort;
    if (effort !== undefined && !["low", "medium", "high"].includes(String(effort))) return { ok: false, error: `tasks[${i}].effort must be low, medium, or high.` };
    let fallback: string[] | undefined;
    if (t.fallback !== undefined) {
      if (!Array.isArray(t.fallback) || t.fallback.some((h) => typeof h !== "string")) return { ok: false, error: `tasks[${i}].fallback must be an array of harness names.` };
      fallback = [...new Set(t.fallback.map((h: string) => normalizeHarnessKind(h.trim())).filter((h: string) => h && h !== harness))];
    }

    tasks.push({
      id,
      title,
      request,
      writeScope,
      dependsOn,
      validationCommands,
      harness,
      model,
      effort: effort as PlanInput["effort"],
      fallback,
      ...(resourceLocks.length > 0 ? { resourceLocks } : {}),
    });
  }

  let title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "Stampede Plan";
  try {
    title = substituteResources(title, validatedResources, rangeNames);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }

  return {
    ok: true,
    plan: {
      title,
      tasks,
      ...(validatedResources !== undefined ? { resources: validatedResources } : {}),
    },
  };
}

export function buildLeaderPrompt(opts: { leader: string; workers: string[]; marker: string }): string {
  const workerList = opts.workers.join(", ");
  const preferredHarness = opts.workers.find((w) => w !== opts.leader) ?? opts.workers[0] ?? opts.leader;
  const fallbackHarness = opts.workers.find((w) => w !== preferredHarness);
  const exampleTask: Record<string, unknown> = {
    id: "example-task",
    title: "Task 1",
    request: "Detailed instructions for worker 1",
    write_scope: ["src/foo/**"],
    depends_on: [],
    preferred_harness: preferredHarness,
    effort: "medium",
  };
  if (fallbackHarness) {
    exampleTask.fallback = [fallbackHarness];
  }
  const exampleJson = JSON.stringify({
    planId: "EXAMPLE",
    title: "Short summary",
    approvedByUser: true,
    tasks: [exampleTask],
  });

  return [
    `You are the **Stampede Leader** (${opts.leader}) coordinating a parallel multi-harness coding stampede in Herdr.`,
    `Available parallel worker harnesses: ${workerList}.`,
    ``,
    `Follow these rules carefully:`,
    `1. Greet the user briefly and ask what they want to build, refactor, or fix (or clarify their request if they already stated it).`,
    `2. Inspect the repository in read-only mode as needed. Do NOT edit files directly from this Leader tab — workers will execute in isolated git worktrees. If the repository documents exclusive resources (simulators, emulators, devices, ports, test databases), list the ones this plan uses in a plan-level "resources" object and refer to them in requests as {{resource:NAME}}; never choose one just because it is free or running.`,
    `3. Propose a clear parallel task breakdown where independent tasks have **disjoint \`write_scope\` globs** (no two parallel tasks may touch the same file) and assign each task a \`preferred_harness\` from [${workerList}]. Assign harnesses by fit and spread the work across them; do not favour your own harness, and give a one-line reason for each assignment. Tasks may optionally include \`model\` (for example claude: \"sonnet\", codex: \"gpt-5-codex\"), codex \`effort\` (low|medium|high), ordered \`fallback\` harness names, and \`needs\` (an array of plan resource names the task uses exclusively; tasks needing the same resource never run at the same time, and a resource value "A-B" is a range of integers from which each task needing it gets its own value). Tasks may set "ticket" (a card or issue reference, e.g. "fizzy:187" or a URL); if the repository documents an issue tracker, give each task its ticket and update the tracker when a round is dispatched and when it is merged.`,
    `4. Ask the user to confirm or adjust the plan. Do NOT emit the final marker until the user explicitly approves the plan.`,
    `Never use the reserved planId "EXAMPLE" in a real plan.`,
    `5. Once the user approves, output the handoff marker at the very end of your message on a single line with valid JSON (include a unique planId like "round-1"):`,
    `${opts.marker} ${exampleJson}`,
    ``,
    `6. Oversee dispatched workers via \`hc\` without waiting for the user to prompt you:`,
    `   - Stampede will automatically launch worker terminals named "<task-id> (<harness>)".`,
    `   - Run \`hc ls\` to identify their terminal IDs, then start a background watcher for each with \`hc wait <t>\`.`,
    `   - \`hc\` works in this terminal (Herdr.app sets HC_TERMINAL_ID, not HERDR_ENV): ignore any skill that requires HERDR_ENV=1. If \`hc\` is denied by a sandbox, ask the user to approve it.`,
    `   - When a worker stops working, inspect its progress with \`hc read --lines 60 <t>\`.`,
    `   - If a worker is blocked or asking for user input/approval, inform the user immediately of what is requested.`,
    `   - If a worker has a dependency on another worker's deliverable, clearly report that it is paused waiting on that handoff.`,
    `   - If a worker finished, verify its git commits or diffs, and report the completion evidence.`,
    ``,
    `7. You can coordinate multiple rounds of tasks in this same Leader session. Whenever a round finishes or new work is ready, simply propose the next batch of tasks, get user confirmation, and emit another handoff marker (\`${opts.marker} {"planId":"round-2", ...}\`). Stampede will automatically detect the new plan and dispatch the next round of parallel workers.`,
    ``,
    `8. When a task or round completes (not for routine progress updates), report the result, then recommend one concrete next step specific to this repository and the work just finished, with a one-line reason (for example: "Next: merge round-2 and run the test suite, because both workers touched the parser."). Do not end with a generic question such as "What next?" or "Anything else?". If the recommended step needs user approval (merging, pushing, dispatching a new round, destructive commands), ask for that approval before acting.`,
  ].join("\n");
}

// ---------- Interactive Harness Sign-In / Warmup ----------

export interface LoginHarnessItemResult {
  kind: string;
  status: "ready" | "signed_in" | "failed";
  detail?: string;
}

export interface LoginHarnessesOptions {
  herdr: HerdrAdapter;
  workspaceId: string;
  cwd: string;
  harnesses: string[];
  log?: (msg: string) => void;
  /** Called when a harness needs interactive login or folder-trust approval in its focused Herdr tab. */
  waitForUser?: (promptText: string, kind: string, tabId: string) => Promise<void>;
}

export async function loginHarnesses(opts: LoginHarnessesOptions): Promise<LoginHarnessItemResult[]> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const unique = [...new Set(opts.harnesses)];
  const results: LoginHarnessItemResult[] = [];

  for (const kind of unique) {
    log(`\n→ Checking harness "${kind}" in Herdr...`);
    try {
      await opts.herdr.installIntegration(kind);
    } catch {
      // Non-fatal if integration install is unsupported for a custom binary.
    }

    const tab = await opts.herdr.createTab({
      workspaceId: opts.workspaceId,
      cwd: opts.cwd,
      label: `Sign in: ${kind}`,
      focus: true,
    });
    const agentName = `stampede-login-${kind}-${randomBytes(3).toString("hex")}`;

    try {
      const outcome: StartOutcome = await opts.herdr.startAgent({
        name: agentName,
        kind,
        paneId: tab.rootPaneId,
        pollAttempts: 4,
        pollDelayMs: 300,
      });

      if (outcome.status === "started") {
        log(`  ✓ ${kind} is signed in and ready.`);
        results.push({ kind, status: "ready" });
        continue;
      }

      // Needs interactive sign-in, OAuth, API key, or folder-trust approval in the focused tab!
      await opts.herdr.notify(
        `Sign in to ${kind}`,
        `Complete sign-in or folder trust in the "Sign in: ${kind}" tab, then press Enter in Stampede.`,
      );
      const reason =
        outcome.status === "trust_required"
          ? "needs folder-trust approval"
          : "needs interactive sign-in or first-run setup";
      log(`  ! ${kind} ${reason} in the focused Herdr tab ("Sign in: ${kind}").`);

      if (opts.waitForUser) {
        await opts.waitForUser(
          `  Complete sign-in / folder trust in the "Sign in: ${kind}" tab, then press Enter here to continue... `,
          kind,
          tab.tabId,
        );
      }

      // Check if the existing session is now alive, or try starting once more in that pane.
      let ready = false;
      try {
        const info = await opts.herdr.getAgent(outcome.name);
        if (info.status === "idle" || info.status === "working" || info.status === "done") {
          ready = true;
        }
      } catch {
        // Agent may have exited after login/update; try starting a fresh session to confirm.
      }
      if (!ready) {
        const retry = await opts.herdr.startAgent({
          name: `${agentName}-verify`,
          kind,
          paneId: tab.rootPaneId,
          pollAttempts: 4,
          pollDelayMs: 300,
        });
        ready = retry.status === "started";
      }

      if (ready) {
        log(`  ✓ ${kind} is now signed in and ready.`);
        results.push({ kind, status: "signed_in" });
      } else {
        log(`  ⚠ ${kind} could not be confirmed ready yet.`);
        results.push({ kind, status: "failed", detail: `Failed to confirm ${kind} ready after interactive step.` });
      }
    } finally {
      try {
        await opts.herdr.closeTab(tab.tabId);
      } catch {
        // Tab may have already been closed by the user.
      }
    }
  }

  return results;
}

// ---------- Leader Session + Coordinated Stampede Execution ----------

export interface WaitForLeaderPlanOptions {
  herdr: HerdrAdapter;
  agentName: string;
  marker: string;
  defaultHarness: string;
  pollIntervalMs?: number;
  maxPolls?: number;
  log?: (msg: string) => void;
}

export async function waitForLeaderPlan(opts: WaitForLeaderPlanOptions): Promise<ValidatedLeaderPlan> {
  const pollMs = opts.pollIntervalMs ?? 1200;
  const maxPolls = opts.maxPolls ?? Infinity;
  const log = opts.log ?? (() => {});
  let lastInvalidSignature = "";

  for (let poll = 0; poll < maxPolls; poll++) {
    let text = "";
    try {
      text = await opts.herdr.readAgent(opts.agentName, { source: "recent-unwrapped", lines: 800 });
    } catch {
      try {
        text = await opts.herdr.readAgent(opts.agentName, { source: "visible", lines: 200 });
      } catch {
        text = "";
      }
    }

    if (text) {
      const extracted = extractPlanMarker(text, opts.marker);
      if (extracted !== null) {
        const check = validateLeaderPlan(extracted, opts.defaultHarness);
        if (check.ok) {
          return check.plan;
        }
        const sig = JSON.stringify(extracted);
        if (sig !== lastInvalidSignature) {
          lastInvalidSignature = sig;
          log(`  ! Leader emitted an incomplete plan marker (${check.error}); asking Leader to fix it...`);
          try {
            await opts.herdr.prompt(
              opts.agentName,
              `Your ${opts.marker} JSON was invalid: ${check.error}. Once the user has approved the plan, re-emit ${opts.marker} with valid JSON on a single line at the end of your reply.`,
              { until: ["idle", "done", "blocked"], timeoutMs: 120_000 },
            );
          } catch {
            // Continue polling.
          }
        }
      }
    }

    if (poll < maxPolls - 1 && pollMs > 0) {
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  throw new Error(`Timed out waiting for Leader (${opts.agentName}) to emit ${opts.marker}`);
}

export interface CoordinatedStampedeDeps {
  store: Store;
  herdr: HerdrAdapter;
  git: GitAdapter;
}

export interface CoordinatedStampedeOptions {
  workspaceId: string;
  repo: string;
  setup: StampedeSetup;
  initialRequest?: string;
  pollIntervalMs?: number;
  maxLeaderPolls?: number;
  autoApproveTrust?: boolean;
  cleanupOnVerified?: boolean;
  log?: (msg: string) => void;
  waitForUser?: (promptText: string, kind: string, tabId: string) => Promise<void>;
}

export interface CoordinatedStampedeResult {
  plan: ValidatedLeaderPlan;
  runResult: ConcurrentRunResult;
  integrationResult: IntegrationRunResult;
}

export async function runCoordinatedStampede(
  deps: CoordinatedStampedeDeps,
  opts: CoordinatedStampedeOptions,
): Promise<CoordinatedStampedeResult> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const { leader, workers } = opts.setup;

  // 1. Ensure Stampede skills & instructions exist in the repo (non-destructive).
  await initProject({ repo: opts.repo, apply: true });

  // 2. Open focused tab for the Leader harness.
  log(`\n→ Opening Leader tab (${leader})...`);
  const leaderTab = await deps.herdr.createTab({
    workspaceId: opts.workspaceId,
    cwd: opts.repo,
    label: `Leader (${leader})`,
    focus: true,
  });

  const baseAgentName = `stampede-leader-${leader}-${randomBytes(3).toString("hex")}`;
  let leaderAgentName = baseAgentName;
  const startOutcome = await deps.herdr.startAgent({
    name: baseAgentName,
    kind: leader,
    paneId: leaderTab.rootPaneId,
  });

  if (startOutcome.status === "started") {
    leaderAgentName = startOutcome.name;
  } else {
    await deps.herdr.notify(
      `Sign in to ${leader}`,
      `Complete sign-in or folder trust in the "Leader (${leader})" tab, then press Enter in Stampede.`,
    );
    log(`  ! ${leader} requires sign-in or folder trust in the "Leader (${leader})" tab.`);
    if (opts.waitForUser) {
      await opts.waitForUser(
        `  Complete sign-in / folder trust in the "Leader (${leader})" tab, then press Enter here... `,
        leader,
        leaderTab.tabId,
      );
    }
    leaderAgentName = startOutcome.name;
  }

  // 3. Send Leader instructions and wait for user-approved plan marker.
  const token = randomBytes(4).toString("hex");
  const marker = `STAMPEDE_PLAN_${token}:`;
  const promptText =
    buildLeaderPrompt({ leader, workers, marker }) +
    (opts.initialRequest ? `\n\nInitial user request: ${opts.initialRequest}` : "");

  log(`→ Starting planning session with ${leader} in tab "Leader (${leader})"...`);
  log(`  Discuss your goal with ${leader} and approve the plan in that tab.`);
  await deps.herdr.notify(
    `Stampede Leader (${leader}) Ready`,
    `Describe your task and approve the plan in the "Leader (${leader})" tab.`,
  );

  await deps.herdr.prompt(leaderAgentName, promptText, {
    until: ["idle", "done", "blocked"],
    timeoutMs: 300_000,
  });

  const plan = await waitForLeaderPlan({
    herdr: deps.herdr,
    agentName: leaderAgentName,
    marker,
    defaultHarness: workers[0] ?? leader,
    pollIntervalMs: opts.pollIntervalMs,
    maxPolls: opts.maxLeaderPolls,
    log,
  });

  log(`\n✓ Approved plan received from ${leader}: "${plan.title}" (${plan.tasks.length} task(s))`);
  for (const t of plan.tasks) {
    log(`  • [${t.id ?? "auto"}] (${t.harness}) ${t.title ?? t.request} — scope: ${t.writeScope.join(", ")}`);
  }

  // 4. Register DAG in SQLite store and dispatch parallel workers in isolated worktrees.
  const contracts = planTasks(deps.store, plan.tasks, workers[0] ?? leader, false);
  const taskIds = contracts.map((c) => c.id);

  log(`\n→ Launching parallel Stampede workers (${workers.join(", ")})...`);
  const runResult = await runTasks(deps, {
    repo: opts.repo,
    availableHarnesses: workers,
    maxConcurrency: Math.max(2, workers.length),
    autoApproveTrust: opts.autoApproveTrust,
    cleanupOnVerified: opts.cleanupOnVerified,
    warn: (m) => log(`  warning: ${m}`),
  });

  log(`\n${formatStatus(statusView(deps.store))}`);

  // 5. Integrate verified worker branches onto stampede/integration.
  log(`\n→ Integrating verified tasks onto stampede/integration...`);
  const integrationResult = await integrateTasks(deps.store, {
    repo: opts.repo,
    taskIds,
  });

  if (integrationResult.status === "integrated") {
    log(`\n✓ Stampede complete! Integrated ${integrationResult.tasks.length} task(s) onto ${integrationResult.integrationBranch}.`);
    await deps.herdr.notify(
      "Stampede Complete",
      `Integrated ${integrationResult.tasks.length} task(s) onto ${integrationResult.integrationBranch}.`,
      "complete",
    );
  } else {
    log(`\n⚠ Stampede finished with status: ${runResult.status} (integration: ${integrationResult.status}).`);
    await deps.herdr.notify(
      "Stampede Needs Attention",
      `Run status: ${runResult.status}, integration: ${integrationResult.status}.`,
    );
  }

  return { plan, runResult, integrationResult };
}

// ---------- Interactive CLI Console Entrypoint ----------

export function resolveWorkspaceId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.HERDR_WORKSPACE_ID) return env.HERDR_WORKSPACE_ID;
  if (env.HERDR_PLUGIN_CONTEXT_JSON) {
    try {
      const ctx = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON) as Record<string, unknown>;
      if (typeof ctx.workspace_id === "string") return ctx.workspace_id;
      if (typeof ctx.workspaceId === "string") return ctx.workspaceId;
    } catch {
      // Ignore malformed context JSON.
    }
  }
  return undefined;
}

export async function runStampedeConsole(opts: {
  repo?: string;
  workspaceId?: string;
  loginOnly?: boolean;
  initialRequest?: string;
} = {}): Promise<number> {
  const repo = opts.repo ?? process.env.STAMPEDE_REPO ?? process.cwd();
  const herdr = new HerdrAdapter();
  const git = createGitAdapter();
  let workspaceId = opts.workspaceId ?? resolveWorkspaceId();

  if (!workspaceId) {
    try {
      const snap = (await herdr.snapshot()) as Record<string, unknown> | undefined;
      const result = (snap?.result ?? snap) as Record<string, unknown> | undefined;
      const workspaces = Array.isArray(result?.workspaces) ? (result.workspaces as Record<string, unknown>[]) : [];
      const firstId = workspaces[0]?.workspace_id;
      if (typeof firstId === "string") workspaceId = firstId;
    } catch {
      // Handled below if still undefined.
    }
  }

  if (!workspaceId) {
    console.error("error: HERDR_WORKSPACE_ID is required. Run Stampede from Herdr ('Start Stampede' action) or pass --workspace <id>.");
    return 1;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const setupPath = defaultSetupFile(repo);

  try {
    console.log("====================================================");
    console.log("  STAMPEDE — Multi-Harness Coordinator for Herdr");
    console.log("====================================================\n");

    const installed = detectInstalledHarnesses();
    let setup = loadSetup(setupPath);

    const promptForSetup = async (current: StampedeSetup | null): Promise<StampedeSetup> => {
      console.log("Available Herdr coding harnesses:");
      HARNESS_CATALOG.forEach((h, i) => {
        const badge = installed.has(h.kind) ? "✓ installed" : "  not found";
        console.log(`  ${String(i + 1).padStart(2, " ")}) ${h.kind.padEnd(11, " ")} — ${h.label.padEnd(20, " ")} [${badge}]`);
      });
      console.log("");

      const defaultLeader = current?.leader ?? ([...installed][0] || "claude");
      const defaultWorkers = current?.workers ?? (installed.size > 0 ? [...installed].slice(0, 3) : ["claude", "codex"]);

      const leaderAns = await rl.question(`Choose Leader harness (name or 1-${HARNESS_CATALOG.length}) [${defaultLeader}]: `);
      const leader = parseSingleHarness(leaderAns, defaultLeader);

      const workersAns = await rl.question(
        `Choose Worker harnesses for parallel execution (comma-separated) [${defaultWorkers.join(", ")}]: `,
      );
      const workers = parseHarnessList(workersAns, defaultWorkers);

      const nextSetup: StampedeSetup = { leader, workers };
      saveSetup(nextSetup, setupPath);
      return nextSetup;
    };

    const waitForUser = async (promptText: string) => {
      await rl.question(promptText);
    };

    if (opts.loginOnly) {
      if (!setup) setup = await promptForSetup(null);
      await loginHarnesses({
        herdr,
        workspaceId,
        cwd: repo,
        harnesses: [setup.leader, ...setup.workers],
        waitForUser,
      });
      return 0;
    }

    if (setup) {
      console.log(`Saved configuration:`);
      console.log(`  Leader : ${setup.leader}`);
      console.log(`  Workers: ${setup.workers.join(", ")}\n`);
      const actionAns = (
        await rl.question(
          "Press Enter to start, type 'login' to sign into harnesses in Herdr, or type 'change' to pick different harnesses: ",
        )
      )
        .trim()
        .toLowerCase();

      if (actionAns === "change") {
        setup = await promptForSetup(setup);
        const loginAns = (await rl.question("Sign into / verify these harnesses in Herdr now? (y/N): ")).trim().toLowerCase();
        if (loginAns === "y" || loginAns === "yes") {
          await loginHarnesses({
            herdr,
            workspaceId,
            cwd: repo,
            harnesses: [setup.leader, ...setup.workers],
            waitForUser,
          });
        }
      } else if (actionAns === "login") {
        await loginHarnesses({
          herdr,
          workspaceId,
          cwd: repo,
          harnesses: [setup.leader, ...setup.workers],
          waitForUser,
        });
      }
    } else {
      setup = await promptForSetup(null);
      const loginAns = (await rl.question("Sign into / verify these harnesses in Herdr first? (Y/n): ")).trim().toLowerCase();
      if (loginAns !== "n" && loginAns !== "no") {
        await loginHarnesses({
          herdr,
          workspaceId,
          cwd: repo,
          harnesses: [setup.leader, ...setup.workers],
          waitForUser,
        });
      }
    }

    const store = new Store();
    try {
      const res = await runCoordinatedStampede(
        { store, herdr, git },
        {
          workspaceId,
          repo,
          setup,
          initialRequest: opts.initialRequest,
          waitForUser,
        },
      );
      return res.runResult.status === "verified" ? 0 : 1;
    } finally {
      store.close();
    }
  } finally {
    rl.close();
  }
}

// ---------- Herdr.app Desktop GPUI Mod Installer ----------

export interface InstallHerdrAppModOptions {
  appHome?: string;
  pluginRoot?: string;
  platform?: NodeJS.Platform;
}

export interface InstallHerdrAppModResult {
  appHome: string;
  modDir: string;
  keysUpdated: boolean;
  paletteUpdated: boolean;
  shortcut: string;
}

/** Files in the source mod folder that are never installed (node:test files). */
function isExcludedModFile(name: string): boolean {
  return name.endsWith(".test.mjs");
}

/** Name of the manifest the installer writes into the installed mod folder. */
export const MOD_INSTALL_MANIFEST = ".stampede-install.json";

/** Relative file paths (POSIX separators) under `root` that should be installed. */
function listModFiles(root: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listModFiles(root, relPath));
    } else if (entry.isFile() && !isExcludedModFile(entry.name) && relPath !== MOD_INSTALL_MANIFEST) {
      out.push(relPath);
    }
  }
  return out;
}

/** A manifest entry is only trusted if it is a plain relative path inside the mod folder. */
function isSafeManifestPath(p: unknown): p is string {
  if (typeof p !== "string" || p.length === 0 || p.startsWith("/") || p.includes("\\")) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function readInstallManifest(dest: string): string[] {
  const path = join(dest, MOD_INSTALL_MANIFEST);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { files?: unknown };
    return Array.isArray(parsed.files) ? parsed.files.filter(isSafeManifestPath) : [];
  } catch {
    return [];
  }
}

/**
 * Install `src` into `dest` recursively (skipping test files) and record what was
 * installed in a manifest. Only paths listed in the previous manifest that are no
 * longer in the source are removed, plus directories that removal leaves empty.
 * Files the installer never wrote (e.g. Herdr's own gpui-kit.d.ts / jsconfig.json)
 * are never touched.
 */
function syncModDir(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  const files = listModFiles(src);
  for (const rel of files) {
    const to = join(dest, ...rel.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(src, ...rel.split("/")), to);
  }

  const current = new Set(files);
  for (const rel of readInstallManifest(dest)) {
    if (current.has(rel)) continue;
    const segs = rel.split("/");
    const target = join(dest, ...segs);
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) rmSync(target, { force: true });
    // Prune parent directories left empty, never above dest.
    for (let i = segs.length - 1; i > 0; i--) {
      const dir = join(dest, ...segs.slice(0, i));
      if (!existsSync(dir) || readdirSync(dir).length > 0) break;
      rmdirSync(dir);
    }
  }

  writeFileSync(
    join(dest, MOD_INSTALL_MANIFEST),
    JSON.stringify({ version: 1, files: [...files].sort() }, null, 2) + "\n",
    "utf8",
  );
}

export function installHerdrAppMod(opts: InstallHerdrAppModOptions = {}): InstallHerdrAppModResult {
  const appHome = opts.appHome ?? process.env.HERDR_APP_HOME ?? join(homedir(), ".config", "herdr-app");
  const defaultPluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const pluginRoot = opts.pluginRoot ?? defaultPluginRoot;
  const srcModDir = join(pluginRoot, "herdr-app", "mods", "stampede");
  const destModDir = join(appHome, "mods", "stampede");

  syncModDir(srcModDir, destModDir);

  // Merge shortcut into keys.json without overwriting existing bindings.
  const keysPath = join(appHome, "keys.json");
  const isMac = (opts.platform ?? process.platform) === "darwin";
  const shortcut = isMac ? "cmd-shift-s" : "ctrl-shift-s";
  let keysUpdated = false;
  let keysObj: Record<string, Record<string, unknown>> = { global: {} };
  if (existsSync(keysPath)) {
    try {
      keysObj = JSON.parse(readFileSync(keysPath, "utf8")) as Record<string, Record<string, unknown>>;
    } catch {
      keysObj = { global: {} };
    }
  }
  if (!keysObj.global || typeof keysObj.global !== "object") {
    keysObj.global = {};
  }
  const hasBinding = Object.values(keysObj.global).some((v) => v === "mod.open:stampede");
  if (!hasBinding && !(shortcut in keysObj.global)) {
    keysObj.global[shortcut] = "mod.open:stampede";
    writeFileSync(keysPath, JSON.stringify(keysObj, null, 2) + "\n", "utf8");
    keysUpdated = true;
  }

  // Register "Start Stampede" in frame/palette/main.js if present.
  const palettePath = join(appHome, "frame", "palette", "main.js");
  let paletteUpdated = false;
  if (existsSync(palettePath)) {
    const src = readFileSync(palettePath, "utf8");
    const entryLine = `  ["mod.open", { name: "stampede" }, "Agent", "Start Stampede", "stampede swarm parallel multi harness leader"],`;
    if (!src.includes(`"Start Stampede"`)) {
      const target = `  ["agent.next", {}, "Agent", "Next agent", ""],`;
      if (src.includes(target)) {
        writeFileSync(palettePath, src.replace(target, `${entryLine}\n${target}`), "utf8");
        paletteUpdated = true;
      }
    }
  }

  return {
    appHome,
    modDir: destModDir,
    keysUpdated,
    paletteUpdated,
    shortcut,
  };
}

