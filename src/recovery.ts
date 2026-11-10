// Recovery, fencing, retry policy, and pause/resume/stop lifecycle (Phase 4 — plan.md §6, §12, §13).
// Core safety rules:
// 1. A timeout or crash alone MUST NOT cause reassignment until the old worker is confirmed
//    stopped or fenced off from shared operations.
// 2. If a crashed coordinator missed a worker's completion, reconcile checks git ground-truth
//    first and recovers the verified commit without re-running the task.
// 3. Worktrees and branches with partial/unmerged work are NEVER deleted during recovery or stop.
import { existsSync } from "node:fs";
import type { HerdrAdapter } from "./adapters/herdr.js";
import type { GitAdapter } from "./adapters/git.js";
import type { Store, TaskRecord, CoordinatorStatus } from "./storage/store.js";

export const DEFAULT_MAX_ATTEMPTS = 2;

export interface FenceOutcome {
  ok: boolean;
  workerId: string | null;
  reason: "no_worker" | "already_stopped" | "stopped_by_coordinator" | "worker_still_working";
}

/**
 * Confirm a worker agent is stopped or actively fence it via Herdr.
 * Returns `ok: false` if the agent is still actively `working` after fencing attempts.
 */
export async function fenceWorker(herdr: HerdrAdapter, workerId: string | null): Promise<FenceOutcome> {
  if (!workerId) {
    return { ok: true, workerId: null, reason: "no_worker" };
  }

  const probeStatus = async (): Promise<string | undefined> => {
    try {
      const info = await herdr.getAgent(workerId);
      return info.status;
    } catch {
      return undefined;
    }
  };

  const initial = await probeStatus();
  if (!initial || initial === "done") {
    return { ok: true, workerId, reason: "already_stopped" };
  }

  // Attempt to interrupt/stop the agent
  try {
    if (typeof herdr.stopAgent === "function") {
      await herdr.stopAgent(workerId);
    } else if (typeof herdr.sendKeys === "function") {
      await herdr.sendKeys(workerId, ["C-c"]);
    }
  } catch {
    // Re-probe below to confirm actual status
  }

  const after = await probeStatus();
  if (after === "working") {
    return { ok: false, workerId, reason: "worker_still_working" };
  }
  return { ok: true, workerId, reason: "stopped_by_coordinator" };
}

export interface ReconcileOptions {
  repo: string;
  /** Maximum attempts allowed per task (including initial attempt). Default: 2. */
  maxAttempts?: number;
  /** Retry tasks already in 'failed' state if attempt < maxAttempts (default: false). */
  retryFailed?: boolean;
  /** Force fencing even if lease has not yet expired (e.g. after explicit coordinator crash recovery). Default: false. */
  forceFenceActive?: boolean;
  /** Clock override for deterministic lease-expiry testing. */
  now?: () => number;
}

export type ReconcileAction =
  | "recovered_verified"
  | "still_active"
  | "fenced_and_requeued"
  | "fenced_retry_exhausted"
  | "fencing_failed"
  | "requeued_failed";

export interface ReconciledTaskEntry {
  taskId: string;
  previousState: string;
  newState: string;
  action: ReconcileAction;
  attempt: number;
  commit?: string;
  preservedWorktree?: string | null;
  detail: string;
}

export interface ReconcileResult {
  coordinatorStatus: CoordinatorStatus;
  tasks: ReconciledTaskEntry[];
}

/**
 * Inspect an active task's worktree to see if the worker already committed valid,
 * in-scope work before the coordinator crashed or lost its event stream.
 */
async function tryRecoverCompletedWork(
  git: GitAdapter,
  repo: string,
  rec: TaskRecord,
): Promise<{ ok: true; sha: string; changedPaths: string[] } | { ok: false; reason: string }> {
  const wt = rec.worktree_path;
  const branch = rec.branch;
  if (!wt || !branch || !existsSync(wt)) {
    return { ok: false, reason: "no worktree on disk" };
  }
  try {
    let base = await git.headSha(repo);
    if (rec.report) {
      try {
        const rep = JSON.parse(rec.report) as { base?: string };
        if (typeof rep.base === "string" && rep.base) base = rep.base;
      } catch { /* use repo head */ }
    }
    const curBranch = await git.currentBranch(wt);
    if (curBranch !== branch) return { ok: false, reason: `worktree on '${curBranch ?? "detached"}', expected '${branch}'` };
    const uncommitted = await git.changedPaths(wt);
    if (uncommitted.length > 0) return { ok: false, reason: "uncommitted changes in worktree" };
    const changed = await git.changedPathsSince(wt, base);
    if (changed.length === 0) return { ok: false, reason: "no committed changes since base" };
    const scope = git.checkScope(changed, rec.contract.write_scope);
    if (scope.outOfScope.length > 0) return { ok: false, reason: `out-of-scope changes: ${scope.outOfScope.join(", ")}` };
    const sha = await git.headSha(wt);
    const vc = await git.verifyCommit(wt, sha, branch, base);
    if (!vc.ok || !vc.sha) return { ok: false, reason: `commit not verified: ${vc.reason}` };
    return { ok: true, sha: vc.sha, changedPaths: changed.map((c) => c.path) };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

/**
 * Reconcile durable task state after a coordinator crash, worker crash, or timeout:
 * 1. Recovers valid completed commits from active worktrees (state polling fallback).
 * 2. Leaves healthy, non-expired workers untouched (`still_active`).
 * 3. Fences expired or crashed workers BEFORE any state reset or reassignment.
 * 4. Applies retry budget (`maxAttempts`) while preserving any worktrees/branches from failed attempts.
 */
export async function reconcile(
  deps: { store: Store; herdr: HerdrAdapter; git: GitAdapter },
  opts: ReconcileOptions,
): Promise<ReconcileResult> {
  const { store, herdr, git } = deps;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const now = (opts.now ?? Date.now)();
  const entries: ReconciledTaskEntry[] = [];

  for (const rec of store.listTasks()) {
    const id = rec.contract.id;
    const prev = rec.state;

    if (prev === "leased" || prev === "running" || prev === "reported") {
      // 1. Poll git ground-truth first: did the worker finish and commit valid work?
      const recovered = await tryRecoverCompletedWork(git, opts.repo, rec);
      if (recovered.ok) {
        if (prev === "leased") store.updateState(id, "running", "reconcile: recovered running");
        if (prev === "leased" || prev === "running") {
          store.setReport(id, {
            outcome: "verified",
            recovered_by_reconcile: true,
            changed_paths: recovered.changedPaths,
            commit: recovered.sha,
          });
          store.updateState(id, "reported", "reconcile: recovered commit report");
        }
        store.setVerifiedCommit(id, recovered.sha);
        store.updateState(id, "verified", `reconcile: commit=${recovered.sha}`);
        entries.push({
          taskId: id,
          previousState: prev,
          newState: "verified",
          action: "recovered_verified",
          attempt: rec.attempt,
          commit: recovered.sha,
          preservedWorktree: rec.worktree_path,
          detail: `recovered valid commit ${recovered.sha}`,
        });
        continue;
      }

      // 2. Check if lease is still valid and agent is alive
      const leaseExpired = rec.lease_expires_at !== null && rec.lease_expires_at <= now;
      if (!leaseExpired && !opts.forceFenceActive && rec.worker_id) {
        let agentStatus: string | undefined;
        try {
          agentStatus = (await herdr.getAgent(rec.worker_id)).status;
        } catch {
          agentStatus = undefined;
        }
        if (agentStatus === "working" || agentStatus === "idle") {
          entries.push({
            taskId: id,
            previousState: prev,
            newState: prev,
            action: "still_active",
            attempt: rec.attempt,
            preservedWorktree: rec.worktree_path,
            detail: `worker '${rec.worker_id}' is still ${agentStatus} with valid lease`,
          });
          continue;
        }
      }

      // 3. Lease expired or worker crashed/stalled -> FENCE worker before any reassignment
      const fence = await fenceWorker(herdr, rec.worker_id);
      if (!fence.ok) {
        store.setReport(id, {
          outcome: "needs_human",
          reason: "fencing_failed",
          worker_id: rec.worker_id,
          detail: fence.reason,
        });
        store.updateState(id, "failed", `reconcile: fencing failed for '${rec.worker_id}' (${fence.reason})`);
        entries.push({
          taskId: id,
          previousState: prev,
          newState: "failed",
          action: "fencing_failed",
          attempt: rec.attempt,
          preservedWorktree: rec.worktree_path,
          detail: `worker '${rec.worker_id}' could not be fenced (${fence.reason}); refusing to reassign`,
        });
        continue;
      }

      // Worker is confirmed fenced/stopped. Move task to 'failed', preserving its worktree/branch.
      const failDetail = `reconcile: fenced worker '${rec.worker_id ?? "none"}' (${fence.reason}; ${recovered.reason})`;
      store.setReport(id, {
        outcome: "failed",
        reconciled: true,
        fence_reason: fence.reason,
        preserved_worktree: rec.worktree_path,
        preserved_branch: rec.branch,
        attempt: rec.attempt,
      });
      store.updateState(id, "failed", failDetail);

      if (rec.attempt < maxAttempts) {
        store.updateState(id, "ready", `reconcile: requeued for attempt ${rec.attempt + 1}/${maxAttempts}`);
        entries.push({
          taskId: id,
          previousState: prev,
          newState: "ready",
          action: "fenced_and_requeued",
          attempt: rec.attempt,
          preservedWorktree: rec.worktree_path,
          detail: `${failDetail}; requeued (attempt ${rec.attempt}/${maxAttempts})`,
        });
      } else {
        entries.push({
          taskId: id,
          previousState: prev,
          newState: "failed",
          action: "fenced_retry_exhausted",
          attempt: rec.attempt,
          preservedWorktree: rec.worktree_path,
          detail: `${failDetail}; retry budget exhausted (${rec.attempt}/${maxAttempts})`,
        });
      }
      continue;
    }

    if (prev === "failed" && opts.retryFailed && rec.attempt < maxAttempts) {
      let needsHuman = false;
      if (rec.report) {
        try {
          const rep = JSON.parse(rec.report) as { outcome?: string; reason?: string };
          if (rep.outcome === "needs_human" || rep.reason === "fencing_failed") needsHuman = true;
        } catch { /* ignore */ }
      }
      if (!needsHuman) {
        store.updateState(id, "ready", `reconcile: retryFailed (${rec.attempt + 1}/${maxAttempts})`);
        entries.push({
          taskId: id,
          previousState: "failed",
          newState: "ready",
          action: "requeued_failed",
          attempt: rec.attempt,
          preservedWorktree: rec.worktree_path,
          detail: `requeued failed task (${rec.attempt}/${maxAttempts})`,
        });
      }
    }
  }

  return {
    coordinatorStatus: store.getCoordinatorStatus(),
    tasks: entries,
  };
}

/** Stop new task assignments while letting currently running workers finish safely. */
export function pauseCoordinator(store: Store, reason = "paused by user"): { status: CoordinatorStatus } {
  store.setCoordinatorStatus("paused", reason);
  return { status: "paused" };
}

/** Reconcile state and resume scheduling ready tasks. */
export async function resumeCoordinator(
  deps: { store: Store; herdr: HerdrAdapter; git: GitAdapter },
  opts: ReconcileOptions,
): Promise<ReconcileResult> {
  deps.store.setCoordinatorStatus("running", "resumed by user");
  return reconcile(deps, opts);
}

export interface StopResult {
  status: CoordinatorStatus;
  cancelledTasks: string[];
  fencedWorkers: string[];
  unfenceableWorkers: string[];
}

/**
 * Safely cancel scheduling and active tasks while preserving all branches, worktrees, and state.
 * Never deletes worktrees or discards uncommitted changes.
 */
export async function stopCoordinator(
  deps: { store: Store; herdr: HerdrAdapter },
  reason = "stopped by user",
): Promise<StopResult> {
  const { store, herdr } = deps;
  store.setCoordinatorStatus("stopped", reason);

  const cancelledTasks: string[] = [];
  const fencedWorkers: string[] = [];
  const unfenceableWorkers: string[] = [];

  for (const rec of store.listTasks()) {
    const id = rec.contract.id;
    if (rec.state === "leased" || rec.state === "running") {
      const fence = await fenceWorker(herdr, rec.worker_id);
      if (fence.ok) {
        if (rec.worker_id) fencedWorkers.push(rec.worker_id);
        store.updateState(id, "cancelled", `stop: ${reason} (worktree preserved: ${rec.worktree_path ?? "none"})`);
        cancelledTasks.push(id);
      } else {
        if (rec.worker_id) unfenceableWorkers.push(rec.worker_id);
        store.updateState(id, "failed", `stop: worker '${rec.worker_id}' could not be fenced`);
      }
    } else if (rec.state === "proposed" || rec.state === "ready" || rec.state === "blocked") {
      store.updateState(id, "cancelled", `stop: ${reason}`);
      cancelledTasks.push(id);
    }
  }

  return {
    status: "stopped",
    cancelledTasks,
    fencedWorkers,
    unfenceableWorkers,
  };
}
