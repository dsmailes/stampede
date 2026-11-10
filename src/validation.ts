// Validation runner for Phase 3 safe integration.
// Security rules (plan.md §11):
// 1. Argument-array process invocation ONLY (execFile with shell: false).
// 2. Reject shell metacharacters / injection tokens.
// 3. Do NOT execute model-proposed task validation_commands unless explicitly approved
//    in the project's ValidationPolicy.allowedCommands.
import { execFile } from "node:child_process";

export interface CommandRunResult {
  command: string;
  argv: string[];
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type CommandRunner = (
  bin: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

export function defaultCommandRunner(): CommandRunner {
  return (bin, args, opts) =>
    new Promise((resolve) => {
      execFile(
        bin,
        args,
        {
          cwd: opts.cwd,
          timeout: opts.timeoutMs ?? 300_000,
          maxBuffer: 32 * 1024 * 1024,
          shell: false,
        },
        (err, stdout, stderr) => {
          const code = err
            ? typeof (err as { code?: unknown }).code === "number"
              ? (err as { code: number }).code
              : 1
            : 0;
          resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    });
}

const SHELL_METACHAR_RE = /[;|&`$><\r\n\\]/;

/**
 * Parse a simple whitespace-separated command string into an argv array.
 * Rejects shell metacharacters, quotes, redirects, and subshells.
 */
export function parseCommandArgv(raw: string): { ok: true; argv: string[]; normalized: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty command" };
  if (SHELL_METACHAR_RE.test(trimmed) || trimmed.includes("'") || trimmed.includes('"')) {
    return { ok: false, reason: `unsafe characters in command '${raw}'` };
  }
  const argv = trimmed.split(/\s+/).filter(Boolean);
  if (argv.length === 0) return { ok: false, reason: "empty command" };
  if (argv[0]!.includes("..")) {
    return { ok: false, reason: `path traversal in executable '${argv[0]}'` };
  }
  return { ok: true, argv, normalized: argv.join(" ") };
}

export interface ValidationPolicy {
  /**
   * Explicit allowlist of permitted validation commands (normalized, e.g. ["npm test", "npm run build"]).
   * Any task-proposed validation_command not in this list is rejected without execution.
   */
  allowedCommands?: readonly string[];
  /**
   * Project-wide validation commands configured by the user/project that run on every integration.
   * Each entry is also parsed as argv-only without a shell.
   */
  projectCommands?: readonly string[];
  /** Per-command timeout in ms (default: 300_000). */
  timeoutMs?: number;
}

export type ValidationFailureReason = "unsafe_command" | "unapproved_command" | "command_failed";

export interface ValidationOutcome {
  ok: boolean;
  reason?: ValidationFailureReason;
  failedCommand?: string;
  detail?: string;
  results: CommandRunResult[];
}

/**
 * Validate and run task-level + project-level validation commands in `cwd` using argv-only execution.
 */
export async function runValidation(
  cwd: string,
  taskCommands: readonly string[],
  policy: ValidationPolicy = {},
  runner: CommandRunner = defaultCommandRunner(),
): Promise<ValidationOutcome> {
  const allowed = new Set(
    (policy.allowedCommands ?? []).map((c) => c.trim().split(/\s+/).filter(Boolean).join(" ")),
  );
  const projectCmds = policy.projectCommands ?? [];

  const parsedQueue: { raw: string; argv: string[]; normalized: string; source: "task" | "project" }[] = [];

  for (const raw of taskCommands) {
    const parsed = parseCommandArgv(raw);
    if (!parsed.ok) {
      return {
        ok: false,
        reason: "unsafe_command",
        failedCommand: raw,
        detail: parsed.reason,
        results: [],
      };
    }
    if (!allowed.has(parsed.normalized)) {
      return {
        ok: false,
        reason: "unapproved_command",
        failedCommand: raw,
        detail: `task command '${parsed.normalized}' is not in policy.allowedCommands`,
        results: [],
      };
    }
    parsedQueue.push({ raw, ...parsed, source: "task" });
  }

  for (const raw of projectCmds) {
    const parsed = parseCommandArgv(raw);
    if (!parsed.ok) {
      return {
        ok: false,
        reason: "unsafe_command",
        failedCommand: raw,
        detail: parsed.reason,
        results: [],
      };
    }
    if ( !parsedQueue.some((q) => q.normalized === parsed.normalized)) {
      parsedQueue.push({ raw, ...parsed, source: "project" });
    }
  }

  const results: CommandRunResult[] = [];
  for (const item of parsedQueue) {
    const start = Date.now();
    const [bin, ...args] = item.argv;
    const r = await runner(bin!, args, { cwd, timeoutMs: policy.timeoutMs });
    const durationMs = Date.now() - start;
    const entry: CommandRunResult = {
      command: item.normalized,
      argv: item.argv,
      code: r.code,
      stdout: r.stdout,
      stderr: r.stderr,
      durationMs,
    };
    results.push(entry);
    if (r.code !== 0) {
      return {
        ok: false,
        reason: "command_failed",
        failedCommand: item.normalized,
        detail: `command '${item.normalized}' exited with code ${r.code}`,
        results,
      };
    }
  }

  return { ok: true, results };
}
