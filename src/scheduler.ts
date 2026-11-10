import { randomUUID } from "node:crypto";
import type { TaskContract } from "./storage/contract.js";
import type { Store, TaskState } from "./storage/store.js";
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
   * When omitted, any task's preferred_harness is considered available.
   */
  availableHarnesses?: readonly string[];
  /** Optional fallback harness when a task's preferred_harness is unavailable or at capacity. */
  fallbackHarness?: string;
  /** Optional per-harness active task limit (e.g. { claude: 1, codex: 1 }). */
  harnessCaps?: Readonly<Record<string, number>>;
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

function chooseHarness(
  preferred: string,
  activeByHarness: ReadonlyMap<string, number>,
  opts: SchedulerOptions,
): string | null {
  const avail = opts.availableHarnesses ? new Set(opts.availableHarnesses) : null;
  const caps = opts.harnessCaps;

  const canUse = (h: string): boolean => {
    if (avail && !avail.has(h)) return false;
    if (caps && caps[h] !== undefined && (activeByHarness.get(h) ?? 0) >= caps[h]!) return false;
    return true;
  };

  if (canUse(preferred)) return preferred;
  if (opts.fallbackHarness && canUse(opts.fallbackHarness)) return opts.fallbackHarness;
  return null;
}

/**
 * Select ready tasks (whose dependencies are all 'verified') and atomically claim
 * exclusive leases for them up to `maxConcurrency` (default 2).
 */
export function scheduleReady(store: Store, opts: SchedulerOptions = {}): ScheduledLease[] {
  if (store.getCoordinatorStatus() !== "running") return [];
  const maxConcurrency = opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  if (maxConcurrency <= 0) return [];

  const now = opts.now ?? Date.now;
  const idGen = opts.idGen ?? randomUUID;
  const leaseMs = opts.leaseMs ?? 3_600_000;

  const all = store.listTasks();
  const active = all.filter((r) => ACTIVE_STATES.has(r.state));
  let remainingSlots = maxConcurrency - active.length;
  if (remainingSlots <= 0) return [];

  const activeByHarness = new Map<string, number>();
  for (const r of active) {
    const h = r.contract.preferred_harness;
    activeByHarness.set(h, (activeByHarness.get(h) ?? 0) + 1);
  }

  const ready = computeReadySet(all);
  const scheduled: ScheduledLease[] = [];

  for (const rec of ready) {
    if (remainingSlots <= 0) break;
    const c = rec.contract;
    const harness = chooseHarness(c.preferred_harness, activeByHarness, opts);
    if (!harness) continue;

    const nextAttempt = rec.attempt + 1;
    const suffix = idGen().replace(/[^A-Za-z0-9]/g, "").slice(0, 6) || "worker";
    const workerId = `st-${c.id}-${suffix}`.slice(0, 60);
    const branch = nextAttempt > 1 ? `stampede/${c.id}-a${nextAttempt}` : `stampede/${c.id}`;
    const leaseToken = idGen();
    const leaseExpiresAt = now() + leaseMs;

    const won = store.claimLease(c.id, {
      workerId,
      branch,
      leaseToken,
      leaseExpiresAt,
    });
    if (!won) continue;

    remainingSlots--;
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
