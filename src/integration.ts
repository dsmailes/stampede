// Serial integration queue and conflict management (Phase 3 — plan.md §7 & §13).
// - Never allows workers to merge directly into the integration or user branch.
// - Integrates one verified task at a time in topological dependency order onto a dedicated
//   integration branch inside an isolated integration worktree (never touching the user's checkout).
// - Checks commit provenance, write_scope, cross-task independent file overlaps, and git merge conflicts.
// - Runs approved validation commands after each merge; rolls back the integration branch on failure.
// - Preserves worker branches/worktrees on conflict or validation failure and proposes a bounded
//   resolution task.
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { prepareWorktreeRoot } from "./worktree-volume.js";
import { defaultGitRunner, createGitAdapter, type GitAdapter, type GitRunner } from "./adapters/git.js";
import type { TaskContract } from "./storage/contract.js";
import type { Store, TaskRecord } from "./storage/store.js";
import { topologicalOrder } from "./task-graph.js";
import {
  runValidation,
  defaultCommandRunner,
  type ValidationPolicy,
  type CommandRunner,
  type ValidationOutcome,
} from "./validation.js";

export const DEFAULT_INTEGRATION_BRANCH = "stampede/integration";

export type ApprovalPolicy = "require_approval" | "approved";

export interface IntegrationOptions {
  /** Path to the main git repository. */
  repo: string;
  /** Dedicated integration branch name (default: 'stampede/integration'). */
  integrationBranch?: string;
  /** Baseline commit/ref to branch integrationBranch from if it does not yet exist (default: repo HEAD). */
  baseline?: string;
  /** Optional explicit subset of task IDs to integrate (still processed in topological order). */
  taskIds?: readonly string[];
  /** Validation command policy (allowlist + project-level commands). */
  validationPolicy?: ValidationPolicy;
  /** Custom command runner for validation tests. */
  commandRunner?: CommandRunner;
  /** Custom git runner (defaults to argv-only defaultGitRunner). */
  gitRunner?: GitRunner;
  /** Custom GitAdapter (defaults to createGitAdapter(gitRunner)). */
  git?: GitAdapter;
  /**
   * Optional target user branch (e.g. 'main') to fast-forward once all tasks integrate cleanly.
   * Requires `approvalPolicy: 'approved'`; otherwise stops with `targetMergeStatus: 'pending_approval'`.
   */
  targetBranch?: string;
  /** Approval policy for merging into `targetBranch` (default: 'require_approval'). */
  approvalPolicy?: ApprovalPolicy;
  /**
   * Block independent (non-dependent) tasks that modify the exact same file path even if git
   * would attempt an auto-merge (default: true).
   */
  blockOverlappingPaths?: boolean;
  /** Stop integrating remaining independent tasks on the first conflict/failure (default: false; dependents are always blocked). */
  stopOnFirstFailure?: boolean;
}

export type TaskIntegrationStatus =
  | "integrated"
  | "conflict"
  | "overlap_blocked"
  | "scope_violation"
  | "invalid_commit"
  | "validation_failed"
  | "blocked_by_dependency";

export interface TaskIntegrationResult {
  taskId: string;
  status: TaskIntegrationStatus;
  branch: string | null;
  verifiedCommit: string | null;
  integratedCommit?: string;
  changedPaths?: string[];
  conflictingPaths?: string[];
  validation?: ValidationOutcome;
  reason?: string;
  resolutionProposal?: TaskContract;
}

export interface IntegrationRunResult {
  status: "integrated" | "blocked" | "empty";
  integrationBranch: string;
  baselineSha: string;
  headSha: string;
  tasks: TaskIntegrationResult[];
  targetBranch?: string;
  targetMergeStatus?: "merged" | "pending_approval" | "skipped_due_to_failures";
}

/** Build a bounded conflict-resolution task proposal when two branches conflict or overlap. */
export function proposeConflictResolutionTask(
  task: TaskRecord,
  conflictingTaskId: string | undefined,
  integrationBranch: string,
  conflictingPaths: readonly string[],
): TaskContract {
  const scope = conflictingPaths.length > 0 ? [...conflictingPaths] : [...task.contract.write_scope];
  const deps = conflictingTaskId
    ? [...new Set([...task.contract.depends_on, conflictingTaskId])]
    : [...task.contract.depends_on];
  return {
    id: `resolve-${task.contract.id}`.slice(0, 40),
    title: `Resolve conflict for ${task.contract.id}`,
    objective: `Reconcile branch '${task.branch ?? `stampede/${task.contract.id}`}' with '${integrationBranch}' on paths: ${conflictingPaths.join(", ")}`,
    depends_on: deps,
    write_scope: scope,
    read_scope: task.contract.read_scope,
    acceptance_criteria: [
      `Changes from ${task.contract.id} merge cleanly onto ${integrationBranch}`,
      ...task.contract.acceptance_criteria,
    ],
    validation_commands: task.contract.validation_commands,
    preferred_harness: task.contract.preferred_harness,
    required_skills: task.contract.required_skills,
    risk: "medium",
  };
}

/** Compute transitive dependency ancestor IDs for each task in the store. */
function computeAncestors(records: readonly TaskRecord[]): Map<string, Set<string>> {
  const byId = new Map(records.map((r) => [r.contract.id, r]));
  const memo = new Map<string, Set<string>>();

  const getAnc = (id: string, visiting = new Set<string>()): Set<string> => {
    if (memo.has(id)) return memo.get(id)!;
    const set = new Set<string>();
    if (visiting.has(id)) return set;
    visiting.add(id);
    const rec = byId.get(id);
    if (rec) {
      for (const dep of rec.contract.depends_on) {
        set.add(dep);
        for (const t of getAnc(dep, visiting)) set.add(t);
      }
    }
    visiting.delete(id);
    memo.set(id, set);
    return set;
  };

  for (const r of records) getAnc(r.contract.id);
  return memo;
}

/**
 * Serially integrate verified tasks onto a dedicated integration branch in topological order.
 */
export async function integrateTasks(
  store: Store,
  opts: IntegrationOptions,
): Promise<IntegrationRunResult> {
  const runGit = opts.gitRunner ?? defaultGitRunner();
  const git = opts.git ?? createGitAdapter(runGit);
  const cmdRunner = opts.commandRunner ?? defaultCommandRunner();
  const integrationBranch = opts.integrationBranch ?? DEFAULT_INTEGRATION_BRANCH;
  const blockOverlappingPaths = opts.blockOverlappingPaths ?? true;
  const approvalPolicy = opts.approvalPolicy ?? "require_approval";

  if (integrationBranch.startsWith("-")) {
    throw new Error(`invalid integration branch '${integrationBranch}'`);
  }

  const gitMust = async (cwd: string, args: string[]): Promise<string> => {
    const r = await runGit(["-C", cwd, ...args]);
    if (r.code !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim() || r.stdout.trim()}`);
    }
    return r.stdout.trim();
  };

  const repoHeadBefore = await git.headSha(opts.repo);
  const baselineSha = opts.baseline
    ? await gitMust(opts.repo, ["rev-parse", "--verify", `${opts.baseline}^{commit}`])
    : repoHeadBefore;

  const allRecords = store.listTasks();
  const byId = new Map(allRecords.map((r) => [r.contract.id, r]));
  const ancestorsByTask = computeAncestors(allRecords);

  // Order all known contracts topologically if valid, else fall back to store order
  let orderedIds: string[];
  try {
    orderedIds = topologicalOrder(allRecords.map((r) => r.contract)).map((c) => c.id);
  } catch {
    orderedIds = allRecords.map((r) => r.contract.id);
  }

  const filterSet = opts.taskIds ? new Set(opts.taskIds) : null;
  const queue = orderedIds
    .map((id) => byId.get(id)!)
    .filter((r) => r && (filterSet ? filterSet.has(r.contract.id) : r.state === "verified"));

  if (queue.length === 0) {
    const existingRef = await runGit([
      "-C",
      opts.repo,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${integrationBranch}^{commit}`,
    ]);
    const headSha = existingRef.code === 0 ? existingRef.stdout.trim() : baselineSha;
    return {
      status: "empty",
      integrationBranch,
      baselineSha,
      headSha,
      tasks: [],
    };
  }

  // Track files already modified by integrated tasks (path -> taskId)
  const fileOwner = new Map<string, string>();
  for (const r of allRecords) {
    if (r.state === "integrated" && r.report) {
      try {
        const rep = JSON.parse(r.report) as { changed_paths?: string[] };
        for (const p of rep.changed_paths ?? []) fileOwner.set(p, r.contract.id);
      } catch { /* ignore */ }
    }
  }

  // Create a dedicated temporary worktree for `integrationBranch` so the user's repo checkout is untouched
  const tmpRoot = mkdtempSync(join(prepareWorktreeRoot(opts.repo), "stampede-integrate-"));
  const intWt = join(tmpRoot, "wt");

  try {
    const branchExists =
      (await runGit(["-C", opts.repo, "rev-parse", "--verify", "--quiet", `refs/heads/${integrationBranch}^{commit}`]))
        .code === 0;
    if (branchExists) {
      await gitMust(opts.repo, ["worktree", "add", intWt, integrationBranch]);
    } else {
      await gitMust(opts.repo, ["worktree", "add", "-b", integrationBranch, intWt, baselineSha]);
    }

    const taskResults: TaskIntegrationResult[] = [];
    let currentHead = await git.headSha(intWt);
    let halted = false;

    const markBlocked = (
      rec: TaskRecord,
      status: TaskIntegrationStatus,
      reason: string,
      extra: Partial<TaskIntegrationResult> = {},
    ): TaskIntegrationResult => {
      const existingReport = rec.report ? (JSON.parse(rec.report) as Record<string, unknown>) : {};
      const updatedReport = {
        ...existingReport,
        integration_status: status,
        integration_reason: reason,
        ...(extra.conflictingPaths ? { conflicting_paths: extra.conflictingPaths } : {}),
        ...(extra.resolutionProposal ? { resolution_proposal: extra.resolutionProposal } : {}),
      };
      store.setReport(rec.contract.id, updatedReport);
      if (rec.state === "verified") {
        store.updateState(rec.contract.id, "blocked", `${status}: ${reason}`);
      }
      if (opts.stopOnFirstFailure) halted = true;
      return {
        taskId: rec.contract.id,
        status,
        branch: rec.branch,
        verifiedCommit: rec.verified_commit,
        reason,
        ...extra,
      };
    };

    for (const rec of queue) {
      const id = rec.contract.id;
      if (halted) {
        taskResults.push({
          taskId: id,
          status: "blocked_by_dependency",
          branch: rec.branch,
          verifiedCommit: rec.verified_commit,
          reason: "integration halted due to earlier failure",
        });
        continue;
      }

      // 1. Check that all dependencies in `depends_on` are already 'integrated'
      const unintegratedDeps = rec.contract.depends_on.filter(
        (depId) => store.getTask(depId)?.state !== "integrated",
      );
      if (unintegratedDeps.length > 0) {
        taskResults.push(
          markBlocked(
            rec,
            "blocked_by_dependency",
            `upstream dependency not integrated: ${unintegratedDeps.join(", ")}`,
          ),
        );
        continue;
      }

      // 2. Verify commit provenance & task base
      const sha = rec.verified_commit;
      const branch = rec.branch ?? `stampede/${id}`;
      if (!sha) {
        taskResults.push(markBlocked(rec, "invalid_commit", "task has no verified_commit"));
        continue;
      }

      let taskBase = baselineSha;
      if (rec.report) {
        try {
          const parsed = JSON.parse(rec.report) as { base?: string };
          if (typeof parsed.base === "string" && parsed.base) taskBase = parsed.base;
        } catch { /* fallback to baselineSha */ }
      }

      const vc = await git.verifyCommit(opts.repo, sha, branch, taskBase);
      if (!vc.ok || !vc.sha) {
        taskResults.push(
          markBlocked(rec, "invalid_commit", `commit verification failed: ${vc.reason ?? "unknown"}`),
        );
        continue;
      }

      // 3. Re-verify write_scope against actual commit diff (taskBase...sha)
      const diffOut = await gitMust(opts.repo, [
        "diff",
        "--name-only",
        `${taskBase}...${vc.sha}`,
        "--",
      ]);
      const changedPaths = diffOut
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (changedPaths.length === 0) {
        taskResults.push(markBlocked(rec, "invalid_commit", "commit contains no file changes since base"));
        continue;
      }
      const scopeCheck = git.checkScope(changedPaths, rec.contract.write_scope);
      if (scopeCheck.outOfScope.length > 0) {
        taskResults.push(
          markBlocked(
            rec,
            "scope_violation",
            `out-of-scope files in commit: ${scopeCheck.outOfScope.join(", ")}`,
            { changedPaths },
          ),
        );
        continue;
      }

      // 4. Check for overlapping file modifications with independent already-integrated tasks
      const myAncestors = ancestorsByTask.get(id) ?? new Set<string>();
      if (blockOverlappingPaths) {
        const overlappingPaths: string[] = [];
        let conflictingOwner: string | undefined;
        for (const p of changedPaths) {
          const priorOwner = fileOwner.get(p);
          if (priorOwner && priorOwner !== id && !myAncestors.has(priorOwner)) {
            overlappingPaths.push(p);
            conflictingOwner ??= priorOwner;
          }
        }
        if (overlappingPaths.length > 0) {
          const proposal = proposeConflictResolutionTask(
            rec,
            conflictingOwner,
            integrationBranch,
            overlappingPaths,
          );
          taskResults.push(
            markBlocked(
              rec,
              "overlap_blocked",
              `overlapping changes with independent task '${conflictingOwner}' on: ${overlappingPaths.join(", ")}`,
              {
                changedPaths,
                conflictingPaths: overlappingPaths,
                resolutionProposal: proposal,
              },
            ),
          );
          continue;
        }
      }

      // 5. Perform serial merge (`git merge --no-ff`) inside the isolated integration worktree
      const preMergeSha = await git.headSha(intWt);
      const mergeRes = await runGit([
        "-C",
        intWt,
        "merge",
        "--no-ff",
        "-m",
        `Integrate ${id}: ${rec.contract.title}`,
        vc.sha,
      ]);

      if (mergeRes.code !== 0) {
        // Collect conflicting paths before aborting the merge
        const unmergedOut = await runGit(["-C", intWt, "diff", "--name-only", "--diff-filter=U"]);
        const conflictingPaths = unmergedOut.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        // Abort merge or hard-reset integration worktree back to preMergeSha
        const abortRes = await runGit(["-C", intWt, "merge", "--abort"]);
        if (abortRes.code !== 0) {
          await runGit(["-C", intWt, "reset", "--hard", preMergeSha]);
        }
        const proposal = proposeConflictResolutionTask(
          rec,
          undefined,
          integrationBranch,
          conflictingPaths.length ? conflictingPaths : changedPaths,
        );
        taskResults.push(
          markBlocked(
            rec,
            "conflict",
            `merge conflict on ${conflictingPaths.length ? conflictingPaths.join(", ") : branch}`,
            {
              changedPaths,
              conflictingPaths: conflictingPaths.length ? conflictingPaths : changedPaths,
              resolutionProposal: proposal,
            },
          ),
        );
        continue;
      }

      // 6. Run configured validation commands on the merged integration worktree
      const valOutcome = await runValidation(
        intWt,
        rec.contract.validation_commands,
        opts.validationPolicy ?? {},
        cmdRunner,
      );
      if (!valOutcome.ok) {
        // Roll back the integration branch to preMergeSha so broken merges never persist
        await gitMust(intWt, ["reset", "--hard", preMergeSha]);
        taskResults.push(
          markBlocked(
            rec,
            "validation_failed",
            valOutcome.detail ?? `validation failed (${valOutcome.reason})`,
            {
              changedPaths,
              validation: valOutcome,
            },
          ),
        );
        continue;
      }

      // 7. Merge + validation succeeded: record integrated commit & update state to 'integrated'
      currentHead = await git.headSha(intWt);
      for (const p of changedPaths) {
        fileOwner.set(p, id);
      }
      const existingReport = rec.report ? (JSON.parse(rec.report) as Record<string, unknown>) : {};
      store.setReport(id, {
        ...existingReport,
        integration_status: "integrated",
        integrated_commit: currentHead,
        integration_branch: integrationBranch,
        validation_results: valOutcome.results,
      });
      store.setIntegratedCommit(id, currentHead, integrationBranch);
      store.updateState(id, "integrated", `branch=${integrationBranch} commit=${currentHead}`);

      taskResults.push({
        taskId: id,
        status: "integrated",
        branch,
        verifiedCommit: vc.sha,
        integratedCommit: currentHead,
        changedPaths,
        validation: valOutcome,
      });
    }

    // Verify the user's main checkout HEAD was never altered during integration
    const repoHeadAfter = await git.headSha(opts.repo);
    if (repoHeadAfter !== repoHeadBefore) {
      throw new Error(`source repo HEAD unexpectedly changed from '${repoHeadBefore}' to '${repoHeadAfter}'`);
    }

    const allSucceeded = taskResults.every((t) => t.status === "integrated");
    let targetMergeStatus: IntegrationRunResult["targetMergeStatus"];

    if (opts.targetBranch) {
      if (!allSucceeded) {
        targetMergeStatus = "skipped_due_to_failures";
      } else if (approvalPolicy !== "approved") {
        targetMergeStatus = "pending_approval";
      } else {
        // Fast-forward or update targetBranch ref only if it is not currently checked out in a dirty working tree
        const activeBranch = await git.currentBranch(opts.repo);
        if (activeBranch === opts.targetBranch) {
          const dirty = await git.changedPaths(opts.repo);
          if (dirty.length > 0) {
            throw new Error(`refusing to merge into checked-out target branch '${opts.targetBranch}' with uncommitted changes`);
          }
          await gitMust(opts.repo, ["merge", "--ff-only", integrationBranch]);
        } else {
          await gitMust(opts.repo, ["branch", "-f", opts.targetBranch, currentHead]);
        }
        targetMergeStatus = "merged";
      }
    }

    return {
      status: allSucceeded ? "integrated" : "blocked",
      integrationBranch,
      baselineSha,
      headSha: currentHead,
      tasks: taskResults,
      ...(opts.targetBranch ? { targetBranch: opts.targetBranch, targetMergeStatus } : {}),
    };
  } finally {
    if (existsSync(intWt)) {
      await runGit(["-C", opts.repo, "worktree", "remove", "--force", intWt]).catch(() => {});
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}
