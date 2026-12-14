// Coordinator slice (Phase 1 single-worker + Phase 2 multi-task DAG & concurrent runner).
// AI proposes (the worker harness edits + commits in its own worktree); this deterministic code
// performs shared-state actions and VERIFIES via git before marking anything verified.
// Harness/pane output is untrusted data and is only stored/quoted.
import { randomUUID } from "node:crypto";
import { HerdrError, requireApprovalPolicy, type HerdrAdapter, type TrustPolicy, type StartOutcome } from "./adapters/herdr.js";
import type { GitAdapter } from "./adapters/git.js";
import { validate, type TaskContract } from "./storage/contract.js";
import type { Store, TaskRecord, HarnessHealthRecord } from "./storage/store.js";
import { validateDag, topologicalOrder, unsatisfiedDeps } from "./task-graph.js";
import { scheduleReady, DEFAULT_MAX_CONCURRENCY, type ScheduledLease, type SchedulerOptions } from "./scheduler.js";
import { detectRateLimitSignal, computeBackoffCooldownMs, normalizeHarnessKind } from "./adapters/harnesses.js";
import { modelArgsFor } from "./adapters/model-args.js";
import { resolveContractResources } from "./resources.js";

export const SHARED_RULES = [
  "You are a worker in an isolated git worktree on your own branch.",
  "Edit ONLY files matching the write_scope below; do not touch anything else.",
  "Do not push, merge, switch branches, or edit other worktrees.",
  "When done, `git add` and `git commit` your change on the current branch, then reply with a short summary.",
];

export interface PlanInput {
  request: string;
  writeScope: string[];
  id?: string;
  title?: string;
  dependsOn?: string[];
  harness?: string;
  readScope?: string[];
  validationCommands?: string[];
  acceptanceCriteria?: string[];
  requiredSkills?: string[];
  risk?: TaskContract["risk"];
  model?: string;
  effort?: TaskContract["effort"];
  fallback?: string[];
  /** Plan resource names used exclusively; values are assigned when the task is scheduled. */
  needs?: string[];
  /** The plan's declared resources (required with needs). */
  resources?: Record<string, string>;
}

function isTaskContract(x: PlanInput | TaskContract): x is TaskContract {
  return "objective" in x && "write_scope" in x;
}

/** Minimal MVP decomposition: one bounded task per request; write scope must be explicit. */
export function buildContract(p: PlanInput, harness: string): TaskContract {
  const request = (p.request ?? "").trim();
  const firstLine = (p.title ?? request.split(/\r?\n/)[0] ?? "").trim();
  const contract: TaskContract = {
    id: p.id ?? `t-${randomUUID().slice(0, 8)}`,
    title: firstLine.length > 80 ? firstLine.slice(0, 77) + "..." : firstLine,
    objective: request,
    depends_on: p.dependsOn ?? [],
    write_scope: p.writeScope,
    read_scope: p.readScope ?? [],
    acceptance_criteria: p.acceptanceCriteria ?? [
      "Requested change is committed on the task branch",
      "Only files within write_scope are modified",
    ],
    validation_commands: p.validationCommands ?? [],
    preferred_harness: normalizeHarnessKind(p.harness ?? harness),
    required_skills: p.requiredSkills ?? [],
    risk: p.risk ?? "low",
    ...(p.model !== undefined ? { model: p.model.trim() } : {}),
    ...(p.effort !== undefined ? { effort: p.effort } : {}),
    ...(p.needs !== undefined && p.needs.length > 0 ? { needs: [...p.needs], resources: { ...(p.resources ?? {}) } } : {}),
    ...(p.fallback !== undefined ? { fallback_harnesses: [...new Set(p.fallback.map(normalizeHarnessKind))].filter((h) => h !== normalizeHarnessKind(p.harness ?? harness)) } : {}),
  };
  return contract;
}

/**
 * Validate and persist a multi-task DAG of contracts (or PlanInputs).
 * Tasks are validated as a DAG (cycles, missing deps, duplicate IDs, scope globs)
 * and persisted in topological order as 'proposed' -> 'ready'.
 * With dryRun = true, validates and returns topological order without persisting.
 */
export function planTasks(
  store: Store | undefined,
  inputs: readonly (PlanInput | TaskContract)[],
  defaultHarness: string,
  dryRun = false,
): TaskContract[] {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error("invalid task contract: task graph must contain at least one contract");
  }
  const contracts: TaskContract[] = inputs.map((item) =>
    isTaskContract(item) ? item : buildContract(item, item.harness ?? defaultHarness),
  );
  const existingIds = !dryRun && store ? store.listTasks().map((r) => r.contract.id) : [];
  const baseErrors = validate(contracts);
  const dagErrors = validateDag(contracts, existingIds);
  const allErrors = dagErrors.length ? dagErrors : baseErrors;
  if (allErrors.length) {
    throw new Error(`invalid task contract: ${allErrors.join("; ")}`);
  }
  const ordered = topologicalOrder(contracts, existingIds);
  if (dryRun) return ordered;
  if (!store) throw new Error("store is required when dryRun is false");
  for (const c of ordered) {
    store.insertTask(c, "proposed");
    store.updateState(c.id, "ready", "validated");
  }
  return ordered;
}

/** Validate, persist as 'proposed' then 'ready'. With dryRun, validate only (nothing persisted). */
export function planTask(store: Store, p: PlanInput, harness: string, dryRun = false): TaskContract {
  return planTasks(store, [p], harness, dryRun)[0]!;
}

/** Single-line worker prompt (newlines could submit early in a TUI). Contract is data, JSON-encoded. */
export function buildPrompt(c: TaskContract): string {
  const contract = JSON.stringify({
    id: c.id,
    objective: c.objective,
    write_scope: c.write_scope,
    read_scope: c.read_scope,
    acceptance_criteria: c.acceptance_criteria,
    validation_commands: c.validation_commands,
  });
  return `${SHARED_RULES.join(" ")} TASK CONTRACT (JSON): ${contract}`;
}

export interface RunOptions {
  repo: string;
  /** Opt-in auto-approve of folder-trust dialogs (controlled fixture validation ONLY). */
  autoApproveTrust?: boolean;
  trustPolicy?: TrustPolicy;
  promptTimeoutMs?: number;
  startTimeoutMs?: number;
  /** Remove the worktree after (and only after) successful verification. */
  cleanupOnVerified?: boolean;
  warn?: (msg: string) => void;
  leaseMs?: number;
  /** Pre-claimed lease from the scheduler (skips duplicate claimLease inside runTask). */
  lease?: ScheduledLease;
}

export type RunStatus = "verified" | "failed" | "needs_human";
export interface RunResult {
  status: RunStatus;
  taskId: string;
  harness?: string;
  workerId?: string;
  reason?: string;
  commit?: string;
  workspaceId?: string;
  worktreePath?: string;
  branch?: string;
  changedPaths?: string[];
  report?: Record<string, unknown>;
}

export interface ConcurrentRunOptions extends Omit<RunOptions, "lease">, SchedulerOptions {
  /** Stop scheduling further ready tasks after the first worker failure or needs_human. */
  stopOnFirstFailure?: boolean;
  /** Maximum attempts when requeueing rate-limited tasks onto fallback harnesses (default: 2). */
  maxAttempts?: number;
  /** Requeue rate-limited tasks back to 'ready' so they can move to another harness or wait (default: true). */
  requeueOnRateLimit?: boolean;
}

export interface ConcurrentRunResult {
  status: "verified" | "failed" | "needs_human" | "waiting_cooldown";
  results: RunResult[];
  blockedTaskIds: string[];
  waitingTaskIds?: string[];
}

export interface Deps {
  store: Store;
  herdr: HerdrAdapter;
  git: GitAdapter;
}

const trunc = (s: string, n = 2000) => (s.length > n ? s.slice(0, n) + "…[truncated]" : s);

export function policyFor(o: RunOptions): TrustPolicy {
  if (o.trustPolicy) return o.trustPolicy;
  if (o.autoApproveTrust) return (d) => (d.acceptKeys ? "accept" : "deny"); // never guess
  return requireApprovalPolicy;
}

export async function runTask(d: Deps, taskId: string, o: RunOptions): Promise<RunResult> {
  const { store, herdr, git } = d;
  const warn = o.warn ?? (() => {});
  const rec = store.getTask(taskId);
  if (!rec) throw new Error(`unknown task '${taskId}'`);

  const preLeased = o.lease;
  if (preLeased) {
    if (preLeased.taskId !== taskId) {
      throw new Error(`lease taskId '${preLeased.taskId}' does not match '${taskId}'`);
    }
    if (rec.state !== "leased" || rec.lease_token !== preLeased.leaseToken) {
      throw new Error(`task '${taskId}' does not hold expected lease (state='${rec.state}')`);
    }
  } else if (rec.state !== "ready") {
    throw new Error(`task '${taskId}' is '${rec.state}', expected 'ready'`);
  }

  const stored = preLeased ? preLeased.contract : rec.contract;
  let c = stored;
  const harness = preLeased ? preLeased.harness : c.preferred_harness;
  const result = (r: Omit<RunResult, "taskId">): RunResult => ({ taskId, harness, ...r });

  // Hook staleness only degrades status detection; git is the authority.
  try {
    const line = (await herdr.integrationStatus()).split("\n").find((l) => l.startsWith(`${harness}:`));
    if (line && /outdated|stale/i.test(line)) warn(`herdr integration hooks stale (${line.trim()}); agent status may be degraded`);
  } catch (e) {
    warn(`could not check herdr integration status: ${(e as Error).message}`);
  }

  const base = await git.headSha(o.repo);
  const nextAttempt = preLeased ? rec.attempt : rec.attempt + 1;
  const branch = preLeased ? preLeased.branch : nextAttempt > 1 ? `stampede/${c.id}-a${nextAttempt}` : `stampede/${c.id}`;
  const suffix = preLeased ? preLeased.workerId.split("-").pop() ?? randomUUID().slice(0, 6) : randomUUID().slice(0, 6);
  const workerId = preLeased ? preLeased.workerId : `st-${c.id}-${suffix}`.slice(0, 60);

  if (!preLeased) {
    const leaseInfo = {
      workerId, leaseToken: randomUUID(), branch,
      leaseExpiresAt: Date.now() + (o.leaseMs ?? 3_600_000),
    };
    const claim = (c.needs ?? []).length > 0
      ? store.claimLeaseWithResources(taskId, leaseInfo)
      : { won: store.claimLease(taskId, leaseInfo), waitingFor: undefined };
    if (!claim.won) {
      // A resource wait leaves the task 'ready'; it is not a failure.
      if (claim.waitingFor) throw new Error(`task '${taskId}' is waiting for resource ${claim.waitingFor}`);
      throw new Error(`lost lease race for '${taskId}'`);
    }
    c = resolveContractResources(c, store.getTask(taskId)?.assigned_resources);
  }

  let wt: Awaited<ReturnType<HerdrAdapter["createWorktree"]>>;
  try {
    wt = await herdr.createWorktree({ repo: o.repo, branch, base, label: `${c.id}-${suffix}`.slice(0, 40), focus: false });
  } catch (e) {
    store.updateState(taskId, "ready", `worktree create failed: ${(e as Error).message}`);
    throw e;
  }
  if (!wt.path) {
    // Nothing done in it yet; safe to discard. Release lease back to 'ready'.
    await herdr.removeWorktree(wt.workspaceId).catch(() => {});
    store.updateState(taskId, "ready", "herdr worktree create returned no path");
    throw new Error("herdr worktree create returned no path");
  }
  store.attachWorktree(taskId, { worktreePath: wt.path, branch, workspaceId: wt.workspaceId });
  const where = { workerId, workspaceId: wt.workspaceId, worktreePath: wt.path, branch };

  let startedAgentName: string | undefined;
  // Failures never remove the worktree: it may hold work for a human to inspect.
  const fail = async (reason: string, status: RunStatus = "failed", extra: Record<string, unknown> = {}): Promise<RunResult> => {
    if (startedAgentName && typeof herdr.stopAgent === "function") {
      await herdr.stopAgent(startedAgentName).catch(() => {});
    }
    let screenText = typeof extra.screen === "string" ? extra.screen : "";
    if (!screenText && startedAgentName) {
      try {
        screenText = await herdr.readAgent(startedAgentName, { source: "recent", lines: 30 });
      } catch { /* ignore */ }
    }
    const rl = detectRateLimitSignal(`${reason}\n${screenText}`);
    if (rl) {
      const curHealth = store.getHarnessState(harness);
      const backoffMs = computeBackoffCooldownMs(rl.cooldownMs, curHealth.consecutive_rate_limits);
      store.recordHarnessRateLimit(harness, Date.now() + backoffMs, rl.reason);
      extra = { ...extra, rate_limited: true, cooldown_ms: backoffMs, rate_limit_reason: rl.reason };
    } else {
      store.recordHarnessOutcome(harness, false, reason);
    }
    const report = { outcome: status, reason, base, harness, ...extra };
    store.setReport(taskId, report);
    store.updateState(taskId, "failed", `${status}: ${reason}`);
    return result({ status, reason, report, ...where });
  };

  let started: StartOutcome;
  try {
    const modelConfig = modelArgsFor(harness, harness === normalizeHarnessKind(rec.contract.preferred_harness) ? c.model : undefined, c.effort);
    if (modelConfig.warning) warn(modelConfig.warning);
    started = await herdr.startAgent({
      name: workerId, kind: harness, paneId: wt.rootPaneId,
      agentArgs: modelConfig.args,
      trustPolicy: policyFor(o), timeoutMs: o.startTimeoutMs, pollAttempts: 20, pollDelayMs: 750,
    });
  } catch (e) {
    return fail(`agent start error: ${(e as Error).message}`);
  }
  if (started.status === "trust_required") {
    return fail("trust dialog requires human approval", "needs_human", { agent: started.name, dialog: trunc(started.dialog.text) });
  }
  if (started.status !== "started") {
    const screen = "screen" in started ? trunc(started.screen) : "";
    return fail(`agent did not start (${started.status})`, "failed", { attempts: started.attempts, screen });
  }
  startedAgentName = started.name;
  store.updateState(taskId, "running", `agent=${started.name} trustAccepted=${started.trustAccepted} attempts=${started.attempts.join(",")}`);

  let prePromptStatus: string | undefined;
  try {
    prePromptStatus = (await herdr.getAgent(started.name)).status;
  } catch (e) {
    return fail(`agent status check failed before prompt: ${(e as Error).message}`, "needs_human", { agent: started.name });
  }
  if (prePromptStatus !== "idle") {
    return fail(`agent not idle before prompt (status '${prePromptStatus ?? "none"}')`, "needs_human", { agent: started.name, agent_status: prePromptStatus ?? null });
  }

  let promptStatus: string | undefined;
  try {
    const pr = await herdr.prompt(started.name, buildPrompt(c), { timeoutMs: o.promptTimeoutMs ?? 600_000 });
    promptStatus = pr.status;
  } catch (e) {
    const code = e instanceof HerdrError ? e.code : undefined;
    return fail(`prompt did not complete: ${code ?? (e as Error).message}`, code === "agent_blocked" ? "needs_human" : "failed", { agent: started.name });
  }
  if (promptStatus !== "done" && promptStatus !== "idle") {
    // blocked / working / unknown / missing is NOT success.
    return fail(`worker settled in non-success status '${promptStatus ?? "none"}'`, promptStatus === "blocked" ? "needs_human" : "failed", { agent: started.name });
  }

  // Collect report; the git state below is the authority, worker text is untrusted.
  let summary = "";
  try {
    summary = trunc(await herdr.readAgent(started.name, { source: "recent", lines: 40 }), 1500);
  } catch { /* summary is advisory */ }
  const report: Record<string, unknown> = { agent: started.name, harness, agent_status: promptStatus, base, worker_summary_untrusted: summary };
  store.setReport(taskId, report);
  store.updateState(taskId, "reported", `agent_status=${promptStatus}`);

  // ---- VERIFY (before 'verified', before any worktree removal) ----
  const bad = (reason: string): RunResult => {
    Object.assign(report, { outcome: "failed", verification_failure: reason });
    store.setReport(taskId, report);
    store.updateState(taskId, "failed", `verification: ${reason}`);
    return result({ status: "failed", reason, report, ...where });
  };
  try {
    const repoHead = await git.headSha(o.repo);
    if (repoHead !== base) return bad(`source repo HEAD moved from '${base}' to '${repoHead}'`);
    const sha = await git.headSha(wt.path);
    const cur = await git.currentBranch(wt.path);
    if (cur !== branch) return bad(`worktree on '${cur ?? "detached"}', expected '${branch}'`);
    const uncommitted = await git.changedPaths(wt.path);
    if (uncommitted.length) return bad(`uncommitted changes: ${uncommitted.map((u) => u.path).join(", ")}`);
    const changed = await git.changedPathsSince(wt.path, base);
    const changedPaths = changed.map((p) => p.path);
    report.changed_paths = changedPaths;
    if (changed.length === 0) return bad("no changes since base");
    const scope = git.checkScope(changed, c.write_scope);
    if (scope.outOfScope.length) return bad(`out-of-scope changes: ${scope.outOfScope.join(", ")}`);
    const vc = await git.verifyCommit(wt.path, sha, branch, base);
    if (!vc.ok || !vc.sha) return bad(`commit not verified: ${vc.reason}`);
    report.commit = vc.sha;
    report.outcome = "verified";
    store.setReport(taskId, report);
    store.setVerifiedCommit(taskId, vc.sha);
    store.updateState(taskId, "verified", `commit=${vc.sha}`);
    store.recordHarnessOutcome(harness, true);
    if (o.cleanupOnVerified) {
      try {
        await herdr.removeWorktree(wt.workspaceId);
      } catch (e) {
        warn(`verified, but worktree removal failed: ${(e as Error).message}`);
      }
    }
    return result({ status: "verified", commit: vc.sha, changedPaths, report, ...where });
  } catch (e) {
    return bad(`verification error: ${(e as Error).message}`);
  }
}

/**
 * Run ready tasks across the DAG concurrently (up to `maxConcurrency`, default 2).
 * Uses `scheduleReady` to atomically claim exclusive leases and dispatches `runTask`
 * in parallel worktrees. When a worker completes, newly unblocked dependent tasks
 * are scheduled until no further tasks can run or `stopOnFirstFailure` triggers.
 */
export async function runTasks(d: Deps, o: ConcurrentRunOptions): Promise<ConcurrentRunResult> {
  const { store } = d;
  const maxConcurrency = o.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  const results: RunResult[] = [];
  const inFlight = new Map<string, Promise<void>>();
  const activeWorktreePaths = new Map<string, string>(); // worktreePath -> taskId
  let stopScheduling = false;

  const launchLease = (lease: ScheduledLease): void => {
    const p = (async () => {
      try {
        // Wrap herdr.createWorktree to guard against two concurrent tasks receiving the exact same worktree path
        const guardedHerdr: HerdrAdapter = Object.create(d.herdr);
        guardedHerdr.createWorktree = async (wtOpts) => {
          const wt = await d.herdr.createWorktree(wtOpts);
          if (wt.path) {
            const owner = activeWorktreePaths.get(wt.path);
            if (owner && owner !== lease.taskId) {
              throw new Error(`cross-worktree collision: path '${wt.path}' is already in use by '${owner}'`);
            }
            activeWorktreePaths.set(wt.path, lease.taskId);
          }
          return wt;
        };

        const res = await runTask({ ...d, herdr: guardedHerdr }, lease.taskId, { ...o, lease });
        const rateLimited = res.report?.rate_limited === true;
        if (rateLimited && o.requeueOnRateLimit !== false) {
          const curRec = store.getTask(lease.taskId);
          const maxAttempts = o.maxAttempts ?? 2;
          if (curRec && curRec.state === "failed" && curRec.attempt <= maxAttempts) {
            store.updateState(lease.taskId, "ready", `rate-limited on '${lease.harness}'; requeued`);
          }
        }
        results.push(res);
        if (res.status !== "verified" && !rateLimited && o.stopOnFirstFailure) {
          stopScheduling = true;
        }
      } catch (e) {
        const reason = (e as Error).message;
        const cur = store.getTask(lease.taskId);
        if (cur && cur.state !== "failed" && cur.state !== "verified" && cur.state !== "cancelled") {
          try {
            store.updateState(lease.taskId, "failed", `error: ${reason}`);
          } catch { /* ignore if state cannot transition */ }
        }
        results.push({
          status: "failed",
          taskId: lease.taskId,
          harness: lease.harness,
          workerId: lease.workerId,
          branch: lease.branch,
          reason,
        });
        if (o.stopOnFirstFailure) {
          stopScheduling = true;
        }
      } finally {
        for (const [wtPath, owner] of activeWorktreePaths.entries()) {
          if (owner === lease.taskId) activeWorktreePaths.delete(wtPath);
        }
        inFlight.delete(lease.taskId);
      }
    })();
    inFlight.set(lease.taskId, p);
  };

  while (true) {
    if (!stopScheduling) {
      // Claim one task at a time so each scheduling call uses that task's own
      // fallback order. Keep other ready tasks out of the scheduler's candidate
      // set, while preserving the full store for active-task and harness state.
      const leases: ScheduledLease[] = [];
      const dependencySnapshot = new Map(store.listTasks().map((x) => [x.contract.id, x]));
      const readyTasks = store.listTasks("ready").filter((r) => unsatisfiedDeps(r.contract, dependencySnapshot).length === 0);
      const triedTaskIds = new Set<string>();
      while (true) {
        const activeCount = store.listTasks().filter((r) => ["leased", "running", "reported"].includes(r.state)).length;
        if (activeCount >= maxConcurrency) break;
        const ready = readyTasks.find((r) => !triedTaskIds.has(r.contract.id) && store.getTask(r.contract.id)?.state === "ready");
        if (!ready) break;
        triedTaskIds.add(ready.contract.id);
        const taskFallback = ready.contract.fallback_harnesses ?? [];
        const scopedStore = new Proxy(store, {
          get(target, property) {
            if (property === "listTasks") {
              return (state?: Parameters<Store["listTasks"]>[0]) => {
                const records = target.listTasks(state);
                return records.filter((record) => record.state !== "ready" || record.contract.id === ready.contract.id);
              };
            }
            const value = Reflect.get(target, property, target) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const nextLease = scheduleReady(scopedStore, {
          maxConcurrency: activeCount + 1,
          availableHarnesses: o.availableHarnesses,
          fallbackHarness: o.fallbackHarness,
          preferredHarnesses: [...new Set([...taskFallback, ...(o.preferredHarnesses ?? [])])],
          allowAutoFallback: o.allowAutoFallback,
          harnessCaps: o.harnessCaps,
          reservedCapacity: o.reservedCapacity,
          installedSkillsByHarness: o.installedSkillsByHarness,
          harnessCapabilities: o.harnessCapabilities,
          ignoreCooldowns: o.ignoreCooldowns,
          leaseMs: o.leaseMs,
          now: o.now,
          idGen: o.idGen,
        });
        if (nextLease.length === 0) continue;
        leases.push(...nextLease);
      }
      for (const lease of leases) {
        launchLease(lease);
      }
    }
    if (inFlight.size === 0) break;
    await Promise.race(inFlight.values());
  }

  const all = store.listTasks();
  const byId = new Map(all.map((r) => [r.contract.id, r]));
  const blockedTaskIds = all
    .filter((r) => r.state === "ready" && unsatisfiedDeps(r.contract, byId).length > 0)
    .map((r) => r.contract.id);
  const waitingTaskIds = all
    .filter((r) => r.state === "ready" && unsatisfiedDeps(r.contract, byId).length === 0)
    .map((r) => r.contract.id);

  // Use final state of tasks in store rather than intermediate rate-limit retries
  const anyTaskFailed = all.some((r) => r.state === "failed");
  const anyNeedsHuman = results.some((r) => {
    const cur = byId.get(r.taskId);
    return cur?.state === "failed" && r.status === "needs_human";
  });

  let status: ConcurrentRunResult["status"] = "verified";
  if (anyNeedsHuman) {
    status = "needs_human";
  } else if (anyTaskFailed || blockedTaskIds.length > 0) {
    status = "failed";
  } else if (waitingTaskIds.length > 0) {
    status = "waiting_cooldown";
  }

  return { status, results, blockedTaskIds, waitingTaskIds };
}

export { integrateTasks, DEFAULT_INTEGRATION_BRANCH, type IntegrationOptions, type IntegrationRunResult } from "./integration.js";
export { initProject, SWARM_POLICY_MARKER_START, SWARM_POLICY_MARKER_END, type InitOptions, type InitResult } from "./init.js";
export {
  reconcile,
  fenceWorker,
  pauseCoordinator,
  resumeCoordinator,
  stopCoordinator,
  DEFAULT_MAX_ATTEMPTS,
  type ReconcileOptions,
  type ReconcileResult,
  type StopResult,
} from "./recovery.js";

export type DagTaskStatus = "ready" | "waiting" | "blocked" | "active" | "verified" | "integrated" | "failed" | "cancelled";

export interface StatusTaskEntry {
  id: string;
  title: string;
  state: string;
  dag_status: DagTaskStatus;
  harness: string;
  worker_id: string | null;
  branch: string | null;
  worktree: string | null;
  workspace: string | null;
  commit: string | null;
  integrated_commit: string | null;
  integration_branch: string | null;
  attempt: number;
  depends_on: string[];
  blockers: string[];
}

export interface StatusView {
  coordinator_status?: string;
  harnesses?: HarnessHealthRecord[];
  tasks: StatusTaskEntry[];
  summary: {
    total: number;
    integrated: number;
    verified: number;
    active: number;
    ready: number;
    waiting: number;
    blocked: number;
    failed: number;
  };
  ready_tasks: string[];
  blocked_tasks: string[];
  integration_queue: string[];
  events?: { ts: string; from: string | null; to: string; detail: string | null }[];
  report?: unknown;
}

function computeDagStatus(r: TaskRecord, byId: ReadonlyMap<string, TaskRecord>): { dagStatus: DagTaskStatus; blockers: string[] } {
  const blockers = unsatisfiedDeps(r.contract, byId);
  if (r.state === "integrated") return { dagStatus: "integrated", blockers };
  if (r.state === "verified") return { dagStatus: "verified", blockers };
  if (r.state === "failed") return { dagStatus: "failed", blockers };
  if (r.state === "cancelled") return { dagStatus: "cancelled", blockers };
  if (r.state === "leased" || r.state === "running" || r.state === "reported") {
    return { dagStatus: "active", blockers };
  }
  const hasFailedBlocker = blockers.some((depId) => {
    const dep = byId.get(depId);
    return !dep || dep.state === "failed" || dep.state === "cancelled" || dep.state === "blocked";
  });
  if (r.state === "blocked" || hasFailedBlocker) {
    return { dagStatus: "blocked", blockers };
  }
  if (blockers.length > 0 || r.state === "proposed") {
    return { dagStatus: "waiting", blockers };
  }
  return { dagStatus: "ready", blockers: [] };
}

export function statusView(store: Store, taskId?: string): StatusView {
  const all = store.listTasks();
  const byId = new Map<string, TaskRecord>(all.map((r) => [r.contract.id, r]));
  const recs: TaskRecord[] = taskId ? [byId.get(taskId)].filter((r): r is TaskRecord => !!r) : all;
  if (taskId && recs.length === 0) throw new Error(`unknown task '${taskId}'`);

  const tasks: StatusTaskEntry[] = recs.map((r) => {
    const { dagStatus, blockers } = computeDagStatus(r, byId);
    return {
      id: r.contract.id,
      title: resolveContractResources(r.contract, r.assigned_resources).title,
      state: r.state,
      dag_status: dagStatus,
      harness: r.contract.preferred_harness,
      worker_id: r.worker_id,
      branch: r.branch,
      worktree: r.worktree_path,
      workspace: r.workspace_id,
      commit: r.verified_commit,
      integrated_commit: r.integrated_commit ?? null,
      integration_branch: r.integration_branch ?? null,
      attempt: r.attempt,
      depends_on: r.contract.depends_on,
      blockers,
    };
  });

  const summary = {
    total: tasks.length,
    integrated: tasks.filter((t) => t.dag_status === "integrated").length,
    verified: tasks.filter((t) => t.dag_status === "verified").length,
    active: tasks.filter((t) => t.dag_status === "active").length,
    ready: tasks.filter((t) => t.dag_status === "ready").length,
    waiting: tasks.filter((t) => t.dag_status === "waiting").length,
    blocked: tasks.filter((t) => t.dag_status === "blocked").length,
    failed: tasks.filter((t) => t.dag_status === "failed").length,
  };

  const view: StatusView = {
    coordinator_status: store.getCoordinatorStatus(),
    harnesses: store.listHarnessStates(),
    tasks,
    summary,
    ready_tasks: tasks.filter((t) => t.dag_status === "ready").map((t) => t.id),
    blocked_tasks: tasks.filter((t) => t.dag_status === "waiting" || t.dag_status === "blocked").map((t) => t.id),
    integration_queue: tasks.filter((t) => t.dag_status === "verified").map((t) => t.id),
  };

  if (taskId) {
    view.events = store.listEvents(taskId).map((e) => ({ ts: new Date(e.ts).toISOString(), from: e.from_state, to: e.to_state, detail: e.detail }));
    view.report = recs[0]!.report ? JSON.parse(recs[0]!.report) : undefined;
  }
  return view;
}

/** Human-readable multi-task DAG status table approximating plan.md §12. */
export function formatStatus(view: StatusView): string {
  const lines: string[] = [];
  for (const t of view.tasks) {
    const badge = t.dag_status === "active" ? `[${t.state}]` : `[${t.dag_status}]`;
    const detail =
      t.blockers.length > 0
        ? `depends on ${t.blockers.join(",")}`
        : t.branch ?? t.worktree ?? t.state;
    lines.push(`${badge.padEnd(11)} ${t.id.padEnd(10)} ${t.title.padEnd(24)} ${t.harness.padEnd(11)} ${detail}`);
  }
  lines.push(
    `Integration queue: ${view.integration_queue.length ? view.integration_queue.join(", ") : "empty"}`,
  );
  return lines.join("\n");
}
