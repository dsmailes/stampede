import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { validate, type TaskContract } from "./contract.js";

export const TASK_STATES = [
  "proposed",
  "ready",
  "leased",
  "running",
  "reported",
  "verified",
  "integrated",
  "failed",
  "blocked",
  "cancelled",
] as const;
export type TaskState = (typeof TASK_STATES)[number];

export type CoordinatorStatus = "running" | "paused" | "stopped";

export const TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  proposed: ["ready", "blocked", "cancelled"],
  ready: ["leased", "blocked", "cancelled"],
  leased: ["running", "ready", "failed", "cancelled"],
  running: ["reported", "failed", "cancelled"],
  reported: ["verified", "failed"],
  verified: ["integrated", "blocked"],
  integrated: [],
  failed: ["ready", "cancelled"],
  blocked: ["ready", "cancelled"],
  cancelled: [],
};

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface TaskRecord {
  contract: TaskContract;
  state: TaskState;
  worker_id: string | null;
  worktree_path: string | null;
  branch: string | null;
  lease_token: string | null;
  attempt: number;
  lease_expires_at: number | null;
  workspace_id: string | null;
  /** JSON-encoded structured completion report (untrusted worker text lives inside). */
  report: string | null;
  verified_commit: string | null;
  integrated_commit?: string | null;
  integration_branch?: string | null;
}

export interface TaskEvent {
  id: number;
  task_id: string;
  from_state: string | null;
  to_state: string;
  ts: number;
  detail: string | null;
}

export const SCHEMA_VERSION = 2;

export interface LeaseInfo {
  workerId: string;
  worktreePath?: string;
  branch?: string;
  leaseToken: string;
  leaseExpiresAt?: number | null;
}

/**
 * $HERDR_PLUGIN_STATE_DIR/state.db. A local ./.stampede-state fallback is allowed only
 * for dev/test (NODE_ENV=development|test) or explicit opt-in (STAMPEDE_ALLOW_LOCAL_STATE=1); otherwise throws.
 */
export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HERDR_PLUGIN_STATE_DIR) return join(env.HERDR_PLUGIN_STATE_DIR, "state.db");
  const dev = env.NODE_ENV === "development" || env.NODE_ENV === "test" || env.STAMPEDE_ALLOW_LOCAL_STATE === "1";
  if (!dev) {
    throw new Error("HERDR_PLUGIN_STATE_DIR is not set; refusing to use a local state dir (set STAMPEDE_ALLOW_LOCAL_STATE=1 for dev)");
  }
  return join(process.cwd(), ".stampede-state", "state.db");
}

const STATE_CHECK = `CHECK (state IN (${TASK_STATES.map((s) => `'${s}'`).join(",")}))`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  write_scope TEXT NOT NULL,
  read_scope TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL,
  validation_commands TEXT NOT NULL,
  preferred_harness TEXT NOT NULL,
  required_skills TEXT NOT NULL,
  risk TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'proposed' ${STATE_CHECK},
  worker_id TEXT,
  worktree_path TEXT,
  branch TEXT,
  lease_token TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  workspace_id TEXT,
  report TEXT,
  verified_commit TEXT,
  integrated_commit TEXT,
  integration_branch TEXT
);
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  ts INTEGER NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS task_events_task ON task_events (task_id, id);
CREATE TABLE IF NOT EXISTS coordinator_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const ADDED_COLUMNS = [
  "workspace_id TEXT",
  "report TEXT",
  "verified_commit TEXT",
  "integrated_commit TEXT",
  "integration_branch TEXT",
];

export class Store {
  private db: DatabaseSync;

  /** path: file path or ":memory:". Defaults to defaultDbPath(). */
  constructor(path: string = defaultDbPath()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    const ver = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (ver > SCHEMA_VERSION) {
      this.db.close();
      throw new Error(`unsupported database schema version ${ver} (max supported: ${SCHEMA_VERSION})`);
    }
    this.db.exec(SCHEMA);
    this.migrate(ver);
  }

  private inTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch { /* ignore */ }
      throw e;
    }
  }

  /** PRAGMA user_version based migration wrapped in an immediate transaction. */
  private migrate(ver: number): void {
    if (ver >= SCHEMA_VERSION) return;
    this.inTx(() => {
      const have = new Set(
        (this.db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map((c) => c.name),
      );
      for (const col of ADDED_COLUMNS) {
        if (!have.has(col.split(" ")[0]!)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${col}`);
      }
      const master = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
        .get() as { sql?: string } | undefined;
      if (master?.sql && !master.sql.includes("'integrated'")) {
        this.db.exec(`
          CREATE TABLE tasks_v2 (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            objective TEXT NOT NULL,
            depends_on TEXT NOT NULL,
            write_scope TEXT NOT NULL,
            read_scope TEXT NOT NULL,
            acceptance_criteria TEXT NOT NULL,
            validation_commands TEXT NOT NULL,
            preferred_harness TEXT NOT NULL,
            required_skills TEXT NOT NULL,
            risk TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'proposed' ${STATE_CHECK},
            worker_id TEXT,
            worktree_path TEXT,
            branch TEXT,
            lease_token TEXT,
            attempt INTEGER NOT NULL DEFAULT 0,
            lease_expires_at INTEGER,
            workspace_id TEXT,
            report TEXT,
            verified_commit TEXT,
            integrated_commit TEXT,
            integration_branch TEXT
          );
          INSERT INTO tasks_v2 (
            id,title,objective,depends_on,write_scope,read_scope,acceptance_criteria,
            validation_commands,preferred_harness,required_skills,risk,state,
            worker_id,worktree_path,branch,lease_token,attempt,lease_expires_at,
            workspace_id,report,verified_commit,integrated_commit,integration_branch
          )
          SELECT
            id,title,objective,depends_on,write_scope,read_scope,acceptance_criteria,
            validation_commands,preferred_harness,required_skills,risk,state,
            worker_id,worktree_path,branch,lease_token,attempt,lease_expires_at,
            workspace_id,report,verified_commit,integrated_commit,integration_branch
          FROM tasks;
          DROP TABLE tasks;
          ALTER TABLE tasks_v2 RENAME TO tasks;
        `);
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  private logEvent(id: string, from: string | null, to: string, detail?: string): void {
    this.db
      .prepare("INSERT INTO task_events (task_id, from_state, to_state, ts, detail) VALUES (?,?,?,?,?)")
      .run(id, from, to, Date.now(), detail ?? null);
  }

  listEvents(taskId?: string): TaskEvent[] {
    const rows = taskId
      ? this.db.prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id").all(taskId)
      : this.db.prepare("SELECT * FROM task_events ORDER BY id").all();
    return rows as unknown as TaskEvent[];
  }

  getCoordinatorStatus(): CoordinatorStatus {
    const row = this.db
      .prepare("SELECT value FROM coordinator_meta WHERE key = 'status'")
      .get() as { value?: string } | undefined;
    if (row?.value === "paused" || row?.value === "stopped") return row.value;
    return "running";
  }

  setCoordinatorStatus(status: CoordinatorStatus, detail?: string): void {
    this.inTx(() => {
      const prev = this.getCoordinatorStatus();
      this.db
        .prepare(
          "INSERT INTO coordinator_meta (key, value, updated_at) VALUES ('status', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .run(status, Date.now());
      this.logEvent("__coordinator__", prev, status, detail);
    });
  }

  /** Record worktree/branch/workspace after a lease is claimed. Only valid while leased. */
  attachWorktree(id: string, w: { worktreePath: string; branch: string; workspaceId: string }): void {
    const r = this.db
      .prepare("UPDATE tasks SET worktree_path = ?, branch = ?, workspace_id = ? WHERE id = ? AND state = 'leased'")
      .run(w.worktreePath, w.branch, w.workspaceId, id);
    if (Number(r.changes) !== 1) throw new Error(`cannot attach worktree: '${id}' is not leased`);
  }

  /** Store the structured report (any state after running; JSON-serialised). */
  setReport(id: string, report: unknown): void {
    const r = this.db.prepare("UPDATE tasks SET report = ? WHERE id = ?").run(JSON.stringify(report), id);
    if (Number(r.changes) !== 1) throw new Error(`unknown task '${id}'`);
  }

  /** Store the verified commit SHA. Only valid in state 'reported' (call just before moving to 'verified'). */
  setVerifiedCommit(id: string, sha: string): void {
    const r = this.db
      .prepare("UPDATE tasks SET verified_commit = ? WHERE id = ? AND state = 'reported'")
      .run(sha, id);
    if (Number(r.changes) !== 1) throw new Error(`cannot set verified commit: '${id}' is not reported`);
  }

  /** Store the integrated merge commit SHA and integration branch. Valid when state is 'verified'. */
  setIntegratedCommit(id: string, sha: string, integrationBranch: string): void {
    const r = this.db
      .prepare("UPDATE tasks SET integrated_commit = ?, integration_branch = ? WHERE id = ? AND state = 'verified'")
      .run(sha, integrationBranch, id);
    if (Number(r.changes) !== 1) throw new Error(`cannot set integrated commit: '${id}' is not verified`);
  }

  close(): void {
    this.db.close();
  }

  insertTask(c: TaskContract, state: TaskState = "proposed"): void {
    const errors = validate(c);
    if (errors.length) throw new Error(`invalid contract: ${errors.join("; ")}`);
    if (state !== "proposed" && state !== "ready") throw new Error(`invalid initial state '${state}' (proposed|ready only)`);
    this.inTx(() => {
      this.db
        .prepare(
          `INSERT INTO tasks (id,title,objective,depends_on,write_scope,read_scope,acceptance_criteria,
           validation_commands,preferred_harness,required_skills,risk,state)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          c.id, c.title, c.objective, JSON.stringify(c.depends_on), JSON.stringify(c.write_scope),
          JSON.stringify(c.read_scope), JSON.stringify(c.acceptance_criteria),
          JSON.stringify(c.validation_commands), c.preferred_harness, JSON.stringify(c.required_skills),
          c.risk, state,
        );
      this.logEvent(c.id, null, state, "inserted");
    });
  }

  getTask(id: string): TaskRecord | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    return row ? toRecord(row) : undefined;
  }

  listTasks(state?: TaskState): TaskRecord[] {
    const rows = state
      ? this.db.prepare("SELECT * FROM tasks WHERE state = ? ORDER BY rowid").all(state)
      : this.db.prepare("SELECT * FROM tasks ORDER BY rowid").all();
    return rows.map(toRecord);
  }

  /** Validated transition. Throws on unknown task or illegal transition. Moving to 'ready' clears lease fields. */
  updateState(id: string, to: TaskState, detail?: string): void {
    this.inTx(() => {
      const cur = this.getTask(id);
      if (!cur) throw new Error(`unknown task '${id}'`);
      if (!canTransition(cur.state, to)) throw new Error(`illegal transition ${cur.state} -> ${to} for '${id}'`);
      const clear = to === "ready"
        ? ", worker_id = NULL, worktree_path = NULL, branch = NULL, workspace_id = NULL, lease_token = NULL, lease_expires_at = NULL"
        : "";
      const r = this.db
        .prepare(`UPDATE tasks SET state = ?${clear} WHERE id = ? AND state = ?`)
        .run(to, id, cur.state);
      if (Number(r.changes) !== 1) throw new Error(`concurrent state change for '${id}'`);
      this.logEvent(id, cur.state, to, detail);
    });
  }

  /** Atomic exclusive claim: ready -> leased. Returns true iff this call won. */
  claimLease(id: string, lease: LeaseInfo): boolean {
    return this.inTx(() => {
      const won = this.claimLeaseRaw(id, lease);
      if (won) this.logEvent(id, "ready", "leased", `worker=${lease.workerId}`);
      return won;
    });
  }

  private claimLeaseRaw(id: string, lease: LeaseInfo): boolean {
    const r = this.db
      .prepare(
        `UPDATE tasks SET state = 'leased', worker_id = ?, worktree_path = ?, branch = ?,
         lease_token = ?, lease_expires_at = ?, attempt = attempt + 1
         WHERE id = ? AND state = 'ready' AND lease_token IS NULL`,
      )
      .run(
        lease.workerId, lease.worktreePath ?? null, lease.branch ?? null, lease.leaseToken,
        lease.leaseExpiresAt ?? null, id,
      );
    return Number(r.changes) === 1;
  }
}

function toRecord(row: Record<string, unknown>): TaskRecord {
  const arr = (k: string) => JSON.parse(row[k] as string) as string[];
  const rec: TaskRecord = {
    contract: {
      id: row.id as string,
      title: row.title as string,
      objective: row.objective as string,
      depends_on: arr("depends_on"),
      write_scope: arr("write_scope"),
      read_scope: arr("read_scope"),
      acceptance_criteria: arr("acceptance_criteria"),
      validation_commands: arr("validation_commands"),
      preferred_harness: row.preferred_harness as string,
      required_skills: arr("required_skills"),
      risk: row.risk as TaskContract["risk"],
    },
    state: row.state as TaskState,
    worker_id: row.worker_id as string | null,
    worktree_path: row.worktree_path as string | null,
    branch: row.branch as string | null,
    lease_token: row.lease_token as string | null,
    attempt: row.attempt as number,
    lease_expires_at: row.lease_expires_at as number | null,
    workspace_id: (row.workspace_id as string | null) ?? null,
    report: (row.report as string | null) ?? null,
    verified_commit: (row.verified_commit as string | null) ?? null,
  };
  if (row.integrated_commit !== undefined && row.integrated_commit !== null) {
    rec.integrated_commit = row.integrated_commit as string;
  }
  if (row.integration_branch !== undefined && row.integration_branch !== null) {
    rec.integration_branch = row.integration_branch as string;
  }
  return rec;
}
