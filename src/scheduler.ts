import { randomUUID } from "node:crypto";
import type { TaskContract } from "./storage/contract.js";
import type { Store, TaskState } from "./storage/store.js";
import type { HarnessCapabilities } from "./adapters/harnesses.js";
import { computeReadySet } from "./task-graph.js";

export const DEFAULT_MAX_CONCURRENCY = 2;

export const ACTIVE_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  "leased",
  "running",
  "reported",
]);

export interface SchedulerOptions {
  /** Maximum concurrent active tasks across all harnesses (default: 2). */
  maxConcurrency?: number;
  /**
   * Optional allowlist of available harnesses (e.g. ["claude", "codex"]).
   * When omitted, any task's preferred_harness is considered available unless in cooldown.
   */
  availableHarnesses?: readonly string[];
  /** Optional fallback harness when a task's preferred_harness is unavailable, rate-limited, or at capacity. */
  fallbackHarness?: string;
  /**
   * User-preferred harness ordering for fallback selection (e.g. ["claude", "codex"]).
   * When a task's preferred_harness is rate-limited or unavailable, eligible harnesses are tried in this order,
   * breaking ties by observed historical performance (success_count - failure_count).
   */
  preferredHarnesses?: readonly string[];
  /** Allow automatic fallback across `availableHarnesses` even when `fallbackHarness` is not explicitly set. */
  allowAutoFallback?: boolean;
  /** Optional per-harness active task limit (e.g. { claude: 1, codex: 1 }). */
  harnessCaps?: Readonly<Record<string, number>>;
  /** Optional reserved capacity per harness subtracted from its cap (e.g. { claude: 1 }). */
  reservedCapacity?: Readonly<Record<string, number>>;
  /** Map of harness ID -> installed skill names (or full HarnessCapabilities) for capability matching. */
  installedSkillsByHarness?: Readonly<Record<string, readonly string[]>>;
  /** Optional discovered capabilities per harness. */
  harnessCapabilities?: Readonly<Record<string, HarnessCapabilities>>;
  /** Manual override to ignore active provider rate-limit cooldowns in the store (default: false). */
  ignoreCooldowns?: boolean;
  /** Lease duration in ms (default: 3_600_000). */
  leaseMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** UUID generator override for deterministic tests. */
  idGen?: () => string;
}

export interface ScheduledLease {
  taskId: string;
  contract: TaskContract;
  harness: string;
  workerId: string;
  branch: string;
  leaseToken: string;
  leaseExpiresAt: number;
}

function hasRequiredSkills(
  harness: string,
  requiredSkills: readonly string[],
  opts: SchedulerOptions,
): boolean {
  if (requiredSkills.length === 0) return true;
  const capSkills = opts.harnessCapabilities?.[harness]?.installedSkills;
  const mapSkills = opts.installedSkillsByHarness?.[harness];
  const installed = capSkills ?? mapSkills;
  if (!installed) {
    // If skill inventory was provided for other harnesses or as a map, missing entry means 0 skills installed
    if (opts.harnessCapabilities || opts.installedSkillsByHarness) return false;
    return true;
  }
  const set = new Set(installed);
  return requiredSkills.every((s) => set.has(s));
}

function isHarnessCoolingDown(store: Store, harness: string, nowMs: number, ignoreCooldowns?: boolean): boolean {
  if (ignoreCooldowns) return false;
  const st = store.getHarnessState(harness);
  return st.cooldown_until !== null && st.cooldown_until > nowMs;
}

function chooseHarness(
  store: Store,
  task: TaskContract,
  activeByHarness: ReadonlyMap<string, number>,
  nowMs: number,
  opts: SchedulerOptions,
): string | null {
  const preferred = task.preferred_harness;
  const avail = opts.availableHarnesses ? new Set(opts.availableHarnesses) : null;
  const caps = opts.harnessCaps;
  const reserved = opts.reservedCapacity;

  const canUse = (h: string): boolean => {
    if (avail && !avail.has(h)) return false;
    const capInfo = opts.harnessCapabilities?.[h];
    if (capInfo && (!capInfo.installed || !capInfo.ready || capInfo.estimatedCapacity === "exhausted")) {
      return false;
    }
    if (isHarnessCoolingDown(store, h, nowMs, opts.ignoreCooldowns)) return false;
    if (!hasRequiredSkills(h, task.required_skills, opts)) return false;
    if (caps && caps[h] !== undefined) {
      const effectiveCap = Math.max(0, caps[h]! - (reserved?.[h] ?? 0));
      if ((activeByHarness.get(h) ?? 0) >= effectiveCap) return false;
    }
    return true;
  };

  // 1. Try the task's preferred_harness first
  if (canUse(preferred)) return preferred;

  // 2. Determine candidate fallback harnesses in priority order:
  //    explicit fallbackHarness -> preferredHarnesses -> availableHarnesses (when preferred is cooling down or auto-fallback enabled)
  const preferredCoolingDown = isHarnessCoolingDown(store, preferred, nowMs, opts.ignoreCooldowns);
  const candidates: string[] = [];
  const addCandidate = (h: string) => {
    if (h !== preferred && !candidates.includes(h)) candidates.push(h);
  };

  if (opts.fallbackHarness) addCandidate(opts.fallbackHarness);
  for (const h of opts.preferredHarnesses ?? []) addCandidate(h);
  if (opts.allowAutoFallback || preferredCoolingDown || opts.harnessCapabilities) {
    for (const h of opts.availableHarnesses ?? []) addCandidate(h);
    for (const h of Object.keys(opts.harnessCapabilities ?? {})) addCandidate(h);
  }

  const eligible = candidates.filter(canUse);
  if (eligible.length === 0) return null;

  // If no explicit fallbackHarness matched first, rank remaining candidates by user preference then observed performance
  const prefOrder = opts.preferredHarnesses ? new Map(opts.preferredHarnesses.map((h, i) => [h, i])) : null;
  eligible.sort((a, b) => {
    if (opts.fallbackHarness) {
      if (a === opts.fallbackHarness) return -1;
      if (b === opts.fallbackHarness) return 1;
    }
    if (prefOrder) {
      const pa = prefOrder.get(a) ?? Number.MAX_SAFE_INTEGER;
      const pb = prefOrder.get(b) ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
    }
    const sa = store.getHarnessState(a);
    const sb = store.getHarnessState(b);
    const scoreA = sa.success_count - sa.failure_count;
    const scoreB = sb.success_count - sb.failure_count;
    return scoreB - scoreA;
  });

  return eligible[0]!;
}

/**
 * Select ready tasks (whose dependencies are all 'verified'/'integrated') and atomically claim
 * exclusive leases for them up to `maxConcurrency` (default 2), respecting capability requirements,
 * provider rate-limit cooldowns, concurrency caps, user preferences, and historical performance.
 */
export function scheduleReady(store: Store, opts: SchedulerOptions = {}): ScheduledLease[] {
  if (store.getCoordinatorStatus() !== "running") return [];
  const maxConcurrency = opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  if (maxConcurrency <= 0) return [];

  const now = opts.now ?? Date.now;
  const nowMs = now();
  const idGen = opts.idGen ?? randomUUID;
  const leaseMs = opts.leaseMs ?? 3_600_000;

  const all = store.listTasks();
  const active = all.filter((r) => ACTIVE_STATES.has(r.state));
  let remainingSlots = maxConcurrency - active.length;
  if (remainingSlots <= 0) return [];

  const activeByHarness = new Map<string, number>();
  for (const r of active) {
    // Track active count by the harness actually running the task
    let h = r.contract.preferred_harness;
    if (r.report) {
      try {
        const rep = JSON.parse(r.report) as { harness?: string };
        if (rep.harness) h = rep.harness;
      } catch { /* fallback */ }
    }
    activeByHarness.set(h, (activeByHarness.get(h) ?? 0) + 1);
  }

  // Exclusive resource locks held by active tasks. A ready task that needs a held lock
  // simply waits (stays 'ready') until the holder leaves the active states.
  const heldLocks = new Set<string>();
  for (const r of active) for (const k of r.contract.resource_locks ?? []) heldLocks.add(k);

  const ready = computeReadySet(all);
  const scheduled: ScheduledLease[] = [];

  for (const rec of ready) {
    if (remainingSlots <= 0) break;
    const c = rec.contract;
    const locks = c.resource_locks ?? [];
    if (locks.some((k) => heldLocks.has(k))) continue;
    const harness = chooseHarness(store, c, activeByHarness, nowMs, opts);
    if (!harness) continue;

    const nextAttempt = rec.attempt + 1;
    const suffix = idGen().replace(/[^A-Za-z0-9]/g, "").slice(0, 6) || "worker";
    const workerId = `st-${c.id}-${suffix}`.slice(0, 60);
    const branch = nextAttempt > 1 ? `stampede/${c.id}-a${nextAttempt}` : `stampede/${c.id}`;
    const leaseToken = idGen();
    const leaseExpiresAt = nowMs + leaseMs;

    const won = store.claimLease(c.id, {
      workerId,
      branch,
      leaseToken,
      leaseExpiresAt,
    });
    if (!won) continue;

    remainingSlots--;
    for (const k of locks) heldLocks.add(k);
    activeByHarness.set(harness, (activeByHarness.get(harness) ?? 0) + 1);
    scheduled.push({
      taskId: c.id,
      contract: c.preferred_harness === harness ? c : { ...c, preferred_harness: harness },
      harness,
      workerId,
      branch,
      leaseToken,
      leaseExpiresAt,
    });
  }

  return scheduled;
}
