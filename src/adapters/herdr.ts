// Narrow typed wrapper over the verified `herdr` CLI (0.9.3).
// - All invocations use argv arrays (no shell). Untrusted text is only ever a single argv element.
// - All pane/harness output is untrusted data: it is parsed, never executed or interpolated.
// - Nothing here asserts task success; callers must verify via git ground truth.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { prepareWorktreeRoot } from "../worktree-volume.js";

// ---------- runner boundary (mockable) ----------
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Runner = (argv: string[], opts?: { timeoutMs?: number }) => Promise<RunResult>;

export function defaultRunner(bin: string = process.env.HERDR_BIN_PATH || "herdr"): Runner {
  return (argv, opts) =>
    new Promise((resolve) => {
      execFile(
        bin,
        argv,
        { timeout: opts?.timeoutMs, maxBuffer: 16 * 1024 * 1024, shell: false },
        (err, stdout, stderr) => {
          const code = err
            ? typeof (err as { code?: unknown }).code === "number"
              ? ((err as { code: number }).code)
              : 1
            : 0;
          resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    });
}

export class HerdrError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly argv: string[],
    readonly result: RunResult,
  ) {
    super(message);
    this.name = "HerdrError";
  }
}

// ---------- types ----------
export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";
const STATUSES: readonly string[] = ["idle", "working", "blocked", "done", "unknown"];

function isStartedStatus(s: AgentStatus | undefined): boolean {
  return s === "idle" || s === "working" || s === "done";
}

export interface WorktreeInfo {
  workspaceId: string;
  rootPaneId: string;
  path: string | undefined;
  branch: string | undefined;
  raw: unknown;
}
export interface TabInfo {
  tabId: string;
  rootPaneId: string;
  raw: unknown;
}
export interface AgentInfo {
  name: string;
  /** Absent when integration hooks are stale — never assume present. */
  status: AgentStatus | undefined;
  raw: unknown;
}
export interface PromptResult {
  status: AgentStatus | undefined;
  interactiveReady: boolean | undefined;
  name: string | undefined;
  raw: unknown;
}

/** A parsed startup folder-trust dialog. `text` is untrusted pane output. */
export interface TrustDialog {
  text: string;
  options: { index: number; label: string }[];
  /** Index (into options) of the single cursor-highlighted option; undefined if not detectable. */
  selected: number | undefined;
  /** Index (into options) of the unambiguous "trust" option, if any. */
  trustOption: number | undefined;
  /** Keys that would select trust: `down`×n then `enter`. Undefined if no safe resolution. */
  acceptKeys: string[] | undefined;
}
export type TrustDecision = "accept" | "deny";
export type TrustPolicy = (dialog: TrustDialog, ctx: { name: string; kind: string }) => Promise<TrustDecision> | TrustDecision;
/** Default: never auto-accept; surfaces as `trust_required` for human approval. */
export const requireApprovalPolicy: TrustPolicy = () => "deny";

export type StartOutcome =
  | { status: "started"; name: string; attempts: string[]; trustAccepted: boolean; raw: unknown }
  | { status: "trust_required"; name: string; attempts: string[]; dialog: TrustDialog }
  | { status: "not_ready"; name: string; attempts: string[]; screen: string; error: string }
  | { status: "exited"; name: string; attempts: string[]; screen: string };

export interface StartAgentOptions {
  name: string;
  kind: string;
  paneId: string;
  agentArgs?: string[];
  timeoutMs?: number;
  trustPolicy?: TrustPolicy;
  /** Max relaunches (with fresh names) after exit/"please restart". Default 1. */
  maxRestarts?: number;
  /** Fresh-name generator for relaunch. Default `${base}-r${n}`. */
  freshName?: (base: string, attempt: number) => string;
  /** Post-start/post-trust liveness polls (getAgent). Default 5 polls, 500ms apart. */
  pollAttempts?: number;
  pollDelayMs?: number;
}

// ---------- pure parsers ----------
function parseJson(text: string): unknown {
  const t = text.trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}
function dig(obj: unknown, ...path: string[]): unknown {
  let cur: unknown = obj;
  for (const p of path) {
    if (cur && typeof cur === "object" && p in (cur as object)) cur = (cur as Record<string, unknown>)[p];
    else return undefined;
  }
  return cur;
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function errorCode(r: RunResult): string | undefined {
  for (const s of [r.stdout, r.stderr]) {
    const j = parseJson(s);
    const c = str(dig(j, "error", "code")) ?? str(dig(j, "code"));
    if (c) return c;
  }
  const m = /\b(agent_not_ready|agent_not_found|agent_blocked|agent_prompt_stalled|timeout)\b/.exec(r.stdout + "\n" + r.stderr);
  return m?.[1];
}

function asStatus(v: unknown): AgentStatus | undefined {
  return typeof v === "string" && STATUSES.includes(v) ? (v as AgentStatus) : undefined;
}

export function parseWorktreeCreate(stdout: string): WorktreeInfo {
  const j = parseJson(stdout);
  const workspaceId = str(dig(j, "result", "workspace", "workspace_id"));
  const rootPaneId = str(dig(j, "result", "root_pane", "pane_id"));
  if (!workspaceId || !rootPaneId) throw new Error("worktree create: missing workspace_id/root_pane.pane_id in output");
  // Verified paths: result.worktree.path, then result.root_pane.cwd.
  const path = str(dig(j, "result", "worktree", "path")) ?? str(dig(j, "result", "root_pane", "cwd"));
  const branch = str(dig(j, "result", "worktree", "branch"));
  return { workspaceId, rootPaneId, path, branch, raw: j };
}

export function parseTabCreate(stdout: string): TabInfo {
  const j = parseJson(stdout);
  const tabId = str(dig(j, "result", "tab", "tab_id")) ?? str(dig(j, "result", "tab_id"));
  const rootPaneId = str(dig(j, "result", "root_pane", "pane_id")) ?? str(dig(j, "result", "pane_id"));
  if (!tabId || !rootPaneId) throw new Error("tab create: missing tab_id/root_pane.pane_id in output");
  return { tabId, rootPaneId, raw: j };
}

export function parsePromptResult(stdout: string): PromptResult {
  const j = parseJson(stdout);
  const ready = dig(j, "result", "agent", "interactive_ready");
  return {
    status: asStatus(dig(j, "result", "agent", "agent_status")),
    interactiveReady: typeof ready === "boolean" ? ready : undefined,
    name: str(dig(j, "result", "agent", "name")),
    raw: j,
  };
}

/** Pane text signalling the harness quit and asks for a restart (e.g. after self-update). */
export function detectRestartNeeded(text: string): boolean {
  return /please\s+restart|restart\s+(codex|claude|agy|the\s+(cli|app))/i.test(text);
}

const NEGATIVE = /\b(no|exit|quit|cancel|don'?t|do not|deny|reject)\b/i;
const POSITIVE = /\b(trust|proceed|continue)\b/i;

const NUMBERED = /^\s*(?:([❯›▶→>])\s+)?(\d+)[.)]\s+(.+?)\s*$/;

/**
 * Unnumbered menus (e.g. Claude Code: `❯ No, exit` / `  Yes, I trust this folder`).
 * Requires exactly one cursor-marked line; the options are the contiguous non-blank block around it.
 */
function parseUnnumberedOptions(text: string): { num: number; label: string; marked: boolean }[] | undefined {
  const lines = text.split(/\r?\n/);
  const markedIdx = lines.flatMap((l, i) => (/^\s*[❯›▶→>]\s+\S/.test(l) ? [i] : []));
  if (markedIdx.length !== 1) return undefined;
  let a = markedIdx[0]!;
  let b = a;
  while (a > 0 && lines[a - 1]!.trim() !== "") a--;
  while (b < lines.length - 1 && lines[b + 1]!.trim() !== "") b++;
  const options = lines.slice(a, b + 1).map((l, i) => ({
    num: i + 1,
    label: l.replace(/^\s*[❯›▶→>]?\s*/, "").trim(),
    marked: /^\s*[❯›▶→>]\s/.test(l),
  }));
  // A plain `>` also appears in quoted terminal output. Treat it as a cursor
  // only when the surrounding lines form an unmistakable trust choice.
  if (lines[markedIdx[0]!]!.trimStart().startsWith(">") &&
      (!options.some((o) => POSITIVE.test(o.label)) || !options.some((o) => NEGATIVE.test(o.label)))) return undefined;
  return options;
}

/**
 * Parse a folder-trust dialog from visible pane text. Returns undefined if none is present.
 * Only the LAST block of consecutive numbered lines (numbered exactly 1..n) is considered.
 * The highlight is a space-separated cursor marker (❯ › ▶ → >); exactly one is required,
 * otherwise `selected`/`acceptKeys` are undefined (never guessed).
 */
export function parseTrustDialog(text: string): TrustDialog | undefined {
  if (!/trust|safety check|do you want to (work|proceed)/i.test(text)) return undefined;
  type Row = { num: number; label: string; marked: boolean };
  let block: Row[] = [];
  let last: Row[] = [];
  let anyNumbered = false;
  for (const line of text.split(/\r?\n/)) {
    const m = NUMBERED.exec(line);
    if (m) {
      anyNumbered = true;
      block.push({ num: Number(m[2]), label: m[3]!, marked: !!m[1] });
      last = block;
    } else block = [];
  }
  if (last.length < 2 || last.some((r, i) => r.num !== i + 1)) {
    // A malformed numbered menu is never reinterpreted as an unnumbered one.
    if (anyNumbered) return undefined;
    last = parseUnnumberedOptions(text) ?? [];
    if (last.length < 2) return undefined;
  }
  const options = last.map((r, i) => ({ index: i, label: r.label }));
  const marked = last.flatMap((r, i) => (r.marked ? [i] : []));
  const selected = marked.length === 1 ? marked[0] : undefined;
  const trusting = options.filter((o) => POSITIVE.test(o.label) && !NEGATIVE.test(o.label));
  // Unambiguous only if exactly one option qualifies, else require human.
  const trustOption = trusting.length === 1 ? trusting[0]!.index : undefined;
  let acceptKeys: string[] | undefined;
  if (trustOption !== undefined && selected !== undefined && trustOption >= selected) {
    acceptKeys = [...Array(trustOption - selected).fill("down"), "enter"];
  }
  return { text, options, selected, trustOption, acceptKeys };
}

// ---------- adapter ----------
export class HerdrAdapter {
  constructor(private readonly run: Runner = defaultRunner()) {}

  private async exec(argv: string[], timeoutMs?: number): Promise<RunResult> {
    const r = await this.run(argv, timeoutMs ? { timeoutMs } : undefined);
    if (r.code !== 0) {
      const code = errorCode(r);
      throw new HerdrError(`herdr ${argv.slice(0, 2).join(" ")} failed${code ? ` (${code})` : ""}: ${r.stderr.trim() || r.stdout.trim()}`, code, argv, r);
    }
    return r;
  }

  async createWorktree(o: { repo: string; branch: string; base?: string; label?: string; focus?: boolean }): Promise<WorktreeInfo> {
    const root = prepareWorktreeRoot(o.repo);
    const slug = (o.label ?? o.branch).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40);
    const path = join(root, `worker-${slug}-${randomUUID()}`);
    const argv = ["worktree", "create", "--cwd", o.repo, "--branch", o.branch, "--path", path];
    if (o.base) argv.push("--base", o.base);
    if (o.label) argv.push("--label", o.label);
    if (!o.focus) argv.push("--no-focus");
    return parseWorktreeCreate((await this.exec(argv)).stdout);
  }

  /** Stops hosted worker and removes the worktree. Source-repo workspace is closed separately. */
  async removeWorktree(workspaceId: string): Promise<void> {
    await this.exec(["worktree", "remove", "--workspace", workspaceId, "--force"]);
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    await this.exec(["workspace", "close", workspaceId]);
  }

  async createTab(o: { workspaceId: string; cwd: string; label?: string; focus?: boolean }): Promise<TabInfo> {
    const argv = ["tab", "create", "--workspace", o.workspaceId, "--cwd", o.cwd];
    if (o.label) argv.push("--label", o.label);
    if (o.focus !== false) argv.push("--focus");
    return parseTabCreate((await this.exec(argv)).stdout);
  }

  async closeTab(tabId: string): Promise<void> {
    await this.exec(["tab", "close", tabId]);
  }

  async installIntegration(kind: string): Promise<void> {
    await this.exec(["integration", "install", kind]);
  }

  async openPluginPane(o: {
    pluginId?: string;
    entrypoint: string;
    placement?: string;
    cwd?: string;
    focus?: boolean;
  }): Promise<void> {
    const argv = [
      "plugin",
      "pane",
      "open",
      "--plugin",
      o.pluginId ?? "community.stampede",
      "--entrypoint",
      o.entrypoint,
      "--placement",
      o.placement ?? "tab",
    ];
    if (o.cwd) argv.push("--cwd", o.cwd);
    if (o.focus !== false) argv.push("--focus");
    await this.exec(argv);
  }

  async notify(title: string, body: string, sound: string = "request"): Promise<void> {
    try {
      await this.exec(["notification", "show", title, "--body", body, "--sound", sound]);
    } catch {
      // Non-fatal if notifications are unavailable.
    }
  }

  async getAgent(name: string): Promise<AgentInfo> {
    const j = parseJson((await this.exec(["agent", "get", name])).stdout);
    return { name, status: asStatus(dig(j, "result", "agent", "agent_status") ?? dig(j, "result", "agent_status")), raw: j };
  }

  async readAgent(name: string, o: { lines?: number; source?: "visible" | "recent" | "recent-unwrapped" } = {}): Promise<string> {
    const argv = ["agent", "read", name, "--source", o.source ?? "visible", "--lines", String(o.lines ?? 60), "--format", "text"];
    return (await this.exec(argv)).stdout;
  }

  async sendKeys(name: string, keys: string[]): Promise<void> {
    await this.exec(["agent", "send-keys", name, ...keys]);
  }

  /** Interrupt / stop an agent session via C-c (used for fencing failed/stale workers). */
  async stopAgent(name: string): Promise<void> {
    await this.exec(["agent", "send-keys", name, "C-c"]);
  }

  /** Raw `herdr integration status` text (untrusted; used only for stale-hook warnings). */
  async integrationStatus(): Promise<string> {
    const r = await this.exec(["integration", "status"]);
    return r.stdout + r.stderr;
  }

  async snapshot(): Promise<unknown> {
    return parseJson((await this.exec(["api", "snapshot"])).stdout);
  }

  /** Herdr usage: `agent prompt <TARGET> <TEXT> [OPTIONS]`. name/text are single positional argv elements (no shell). */
  async prompt(name: string, text: string, o: { timeoutMs?: number; until?: AgentStatus[] } = {}): Promise<PromptResult> {
    const argv = ["agent", "prompt", name, text, "--wait"];
    for (const u of o.until ?? []) argv.push("--until", u);
    if (o.timeoutMs) argv.push("--timeout", String(o.timeoutMs));
    // Give the process slightly longer than herdr's own timeout.
    return parsePromptResult((await this.exec(argv, o.timeoutMs ? o.timeoutMs + 10_000 : undefined)).stdout);
  }

  private async tryRead(name: string): Promise<string> {
    try {
      return await this.readAgent(name);
    } catch {
      return "";
    }
  }

  /** Status via getAgent; undefined if absent or the agent is gone. */
  private async tryStatus(name: string): Promise<AgentStatus | undefined> {
    try {
      return (await this.getAgent(name)).status;
    } catch {
      return undefined;
    }
  }

  private async pollStatus(name: string, attempts: number, delayMs: number): Promise<AgentStatus | undefined> {
    let last: AgentStatus | undefined;
    for (let i = 0; i < attempts; i++) {
      const s = await this.tryStatus(name);
      if (s) {
        if (isStartedStatus(s) || s === "blocked") return s;
        last = s;
      }
      if (i < attempts - 1 && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }
    return last;
  }

  /**
   * Start an agent, handling startup trust dialogs (via policy) and self-update exits
   * (relaunch under a FRESH name). Never blind-sends Enter. `started` does NOT imply task progress.
   * Liveness is decided by getAgent (must reach idle|working|done; blocked never counts as started).
   */
  async startAgent(o: StartAgentOptions): Promise<StartOutcome> {
    const policy = o.trustPolicy ?? requireApprovalPolicy;
    const maxRestarts = o.maxRestarts ?? 1;
    const fresh = o.freshName ?? ((base, n) => `${base}-r${n}`);
    const polls = o.pollAttempts ?? 5;
    const delay = o.pollDelayMs ?? 500;
    const attempts: string[] = [];
    let trustAccepted = false;

    for (let attempt = 0; ; attempt++) {
      const name = attempt === 0 ? o.name : fresh(o.name, attempt);
      attempts.push(name);
      const argv = ["agent", "start", name, "--kind", o.kind, "--pane", o.paneId];
      if (o.timeoutMs) argv.push("--timeout", String(o.timeoutMs));
      if (o.agentArgs?.length) argv.push("--", ...o.agentArgs);
      let startErr: HerdrError | undefined;
      let raw: unknown;
      try {
        raw = parseJson((await this.exec(argv, o.timeoutMs ? o.timeoutMs + 10_000 : undefined)).stdout);
      } catch (e) {
        if (!(e instanceof HerdrError)) throw e;
        startErr = e;
      }

      if (!startErr) {
        const st = await this.pollStatus(name, polls, delay);
        if (isStartedStatus(st)) return { status: "started", name, attempts, trustAccepted, raw };
        const screen = await this.tryRead(name);
        if (st === "blocked" || st === "unknown") {
          const dialog = parseTrustDialog(screen);
          if (dialog) return { status: "trust_required", name, attempts, dialog };
          return { status: "not_ready", name, attempts, screen, error: `agent status '${st}' after start` };
        }
        if (attempt < maxRestarts) continue;
        return { status: "exited", name, attempts, screen };
      }

      const screen = await this.tryRead(name);
      if (detectRestartNeeded(screen) && !(await this.tryStatus(name))) {
        if (attempt < maxRestarts) continue;
        return { status: "exited", name, attempts, screen };
      }
      if (startErr.code !== "agent_not_ready") throw startErr;

      const dialog = parseTrustDialog(screen);
      if (!dialog) return { status: "not_ready", name, attempts, screen, error: startErr.message };

      const decision = await policy(dialog, { name, kind: o.kind });
      if (decision !== "accept" || !dialog.acceptKeys) return { status: "trust_required", name, attempts, dialog };

      await this.sendKeys(name, dialog.acceptKeys);
      trustAccepted = true;
      // Confirm the harness reached idle|working|done; blocked must never count as started.
      let after = "";
      let relaunch = false;
      let lastStatus: AgentStatus | undefined;
      for (let i = 0; i < polls; i++) {
        lastStatus = await this.tryStatus(name);
        if (isStartedStatus(lastStatus)) return { status: "started", name, attempts, trustAccepted, raw: undefined };
        after = await this.tryRead(name);
        const again = parseTrustDialog(after);
        if (lastStatus === "blocked") {
          return again
            ? { status: "trust_required", name, attempts, dialog: again }
            : { status: "not_ready", name, attempts, screen: after, error: "agent blocked after trust acceptance" };
        }
        // The accepted dialog may still be rendered for a moment; only a dialog persisting
        // through the final poll counts as "not resolved".
        if (again) {
          if (i === polls - 1) return { status: "trust_required", name, attempts, dialog: again };
        } else if (detectRestartNeeded(after)) {
          relaunch = true;
          break;
        }
        if (i < polls - 1 && delay > 0) await new Promise((r) => setTimeout(r, delay));
      }
      if (!lastStatus && (relaunch || (!after.trim() && attempt < maxRestarts))) {
        if (attempt < maxRestarts) continue;
        return { status: "exited", name, attempts, screen: after };
      }
      return { status: "not_ready", name, attempts, screen: after, error: "agent not confirmed alive after trust acceptance" };
    }
  }
}
