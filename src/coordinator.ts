// Single-worker coordinator slice. AI proposes (the worker harness edits + commits in its own
// worktree); this deterministic code performs shared-state actions and VERIFIES via git before
// marking anything verified. Harness/pane output is untrusted data and is only stored/quoted.
import { randomUUID } from "node:crypto";
import { HerdrError, requireApprovalPolicy, type HerdrAdapter, type TrustPolicy, type StartOutcome } from "./adapters/herdr.js";
import type { GitAdapter } from "./adapters/git.js";
import { validate, type TaskContract } from "./storage/contract.js";
import type { Store, TaskRecord } from "./storage/store.js";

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
  harness?: string;
  readScope?: string[];
  validationCommands?: string[];
  acceptanceCriteria?: string[];
  risk?: TaskContract["risk"];
}

/** Minimal MVP decomposition: one bounded task per request; write scope must be explicit. */
export function buildContract(p: PlanInput, harness: string): TaskContract {
  const request = p.request.trim();
  const firstLine = request.split(/\r?\n/)[0]!.trim();
  return {
    id: p.id ?? `t-${randomUUID().slice(0, 8)}`,
    title: firstLine.length > 80 ? firstLine.slice(0, 77) + "..." : firstLine,
    objective: request,
    depends_on: [],
    write_scope: p.writeScope,
    read_scope: p.readScope ?? [],
    acceptance_criteria: p.acceptanceCriteria ?? [
      "Requested change is committed on the task branch",
      "Only files within write_scope are modified",
    ],
    validation_commands: p.validationCommands ?? [],
    preferred_harness: harness,
    required_skills: [],
    risk: p.risk ?? "low",
  };
}

/** Validate, persist as 'proposed' then 'ready'. With dryRun, validate only (nothing persisted). */
export function planTask(store: Store, p: PlanInput, harness: string, dryRun = false): TaskContract {
  const c = buildContract(p, harness);
  const errors = validate(c);
  if (errors.length) throw new Error(`invalid task contract: ${errors.join("; ")}`);
  if (dryRun) return c;
  store.insertTask(c, "proposed");
  store.updateState(c.id, "ready", "validated");
  return c;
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
}

export type RunStatus = "verified" | "failed" | "needs_human";
export interface RunResult {
  status: RunStatus;
  taskId: string;
  reason?: string;
  commit?: string;
  workspaceId?: string;
  worktreePath?: string;
  branch?: string;
  report?: Record<string, unknown>;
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
  if (rec.state !== "ready") throw new Error(`task '${taskId}' is '${rec.state}', expected 'ready'`);
  const c = rec.contract;
  const result = (r: Omit<RunResult, "taskId">): RunResult => ({ taskId, ...r });

  // Hook staleness only degrades status detection; git is the authority.
  try {
    const line = (await herdr.integrationStatus()).split("\n").find((l) => l.startsWith(`${c.preferred_harness}:`));
    if (line && /outdated|stale/i.test(line)) warn(`herdr integration hooks stale (${line.trim()}); agent status may be degraded`);
  } catch (e) {
    warn(`could not check herdr integration status: ${(e as Error).message}`);
  }

  const base = await git.headSha(o.repo);
  const branch = `stampede/${c.id}`;
  const suffix = randomUUID().slice(0, 6);
  const workerId = `st-${c.id}-${suffix}`.slice(0, 60);

  const won = store.claimLease(taskId, {
    workerId, leaseToken: randomUUID(), branch,
    leaseExpiresAt: Date.now() + (o.leaseMs ?? 3_600_000),
  });
  if (!won) {
    throw new Error(`lost lease race for '${taskId}'`);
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
  const where = { workspaceId: wt.workspaceId, worktreePath: wt.path, branch };

  // Failures never remove the worktree: it may hold work for a human to inspect.
  const fail = (reason: string, status: RunStatus = "failed", extra: Record<string, unknown> = {}): RunResult => {
    const report = { outcome: status, reason, base, ...extra };
    store.setReport(taskId, report);
    store.updateState(taskId, "failed", `${status}: ${reason}`);
    return result({ status, reason, report, ...where });
  };

  let started: StartOutcome;
  try {
    started = await herdr.startAgent({
      name: workerId, kind: c.preferred_harness, paneId: wt.rootPaneId,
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
  const report: Record<string, unknown> = { agent: started.name, agent_status: promptStatus, base, worker_summary_untrusted: summary };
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
    report.changed_paths = changed.map((p) => p.path);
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
    if (o.cleanupOnVerified) {
      try {
        await herdr.removeWorktree(wt.workspaceId);
      } catch (e) {
        warn(`verified, but worktree removal failed: ${(e as Error).message}`);
      }
    }
    return result({ status: "verified", commit: vc.sha, report, ...where });
  } catch (e) {
    return bad(`verification error: ${(e as Error).message}`);
  }
}

export interface StatusView {
  tasks: { id: string; title: string; state: string; branch: string | null; worktree: string | null; workspace: string | null; commit: string | null; attempt: number }[];
  events?: { ts: string; from: string | null; to: string; detail: string | null }[];
  report?: unknown;
}

export function statusView(store: Store, taskId?: string): StatusView {
  const recs: TaskRecord[] = taskId ? [store.getTask(taskId)].filter((r): r is TaskRecord => !!r) : store.listTasks();
  if (taskId && recs.length === 0) throw new Error(`unknown task '${taskId}'`);
  const view: StatusView = {
    tasks: recs.map((r) => ({
      id: r.contract.id, title: r.contract.title, state: r.state, branch: r.branch, worktree: r.worktree_path,
      workspace: r.workspace_id, commit: r.verified_commit, attempt: r.attempt,
    })),
  };
  if (taskId) {
    view.events = store.listEvents(taskId).map((e) => ({ ts: new Date(e.ts).toISOString(), from: e.from_state, to: e.to_state, detail: e.detail }));
    view.report = recs[0]!.report ? JSON.parse(recs[0]!.report) : undefined;
  }
  return view;
}
